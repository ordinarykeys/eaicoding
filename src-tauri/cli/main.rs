//! Single-request console host. It never starts the desktop event loop.
mod runtime;
mod stream;

use stream::Event;

use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead, Read},
    path::PathBuf,
    process::ExitCode,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri_app_lib::{
    cli_build,
    cli_project::{self, Permit, ProjectError},
    process_tree::ProcessTree,
};

const PROTOCOL: u8 = 1;
const MAX_REQUEST: u64 = 64 * 1024;
const HELP: &str = "EAiCoding CLI (read-only by default)\n  eaicoding doctor [--json]\n  eaicoding exec --workspace <dir> [--allow-write <relative-file>]... [--build] [--timeout-seconds 1..3600] [--json | --jsonl]\nRead one UTF-8 JSON request from stdin: protocolVersion, requestId, project, task.\nWith --jsonl, end the request with LF to stream events and optionally send a cancel line (type, requestId, runId).";

#[derive(Debug, Clone, Copy)]
struct Failure(u8, &'static str, &'static str);
const INVALID: Failure = Failure(
    2,
    "invalid_request",
    "请检查命令参数及协议版本、请求编号、工程路径和任务。",
);
const DENIED: Failure = Failure(
    4,
    "permission_denied",
    "操作超出工作区、文件授权或本机策略允许的范围。",
);
const INTERNAL: Failure = Failure(5, "host_failed", "命令行宿主未能完成任务。");

impl From<ProjectError> for Failure {
    fn from(value: ProjectError) -> Self {
        match value {
            ProjectError::Invalid => INVALID,
            ProjectError::Denied => DENIED,
            ProjectError::Missing => Failure(2, "project_not_found", "未找到工作区或工程。"),
            ProjectError::Unavailable => {
                Failure(3, "parser_unavailable", "易语言解析工具或运行环境不可用。")
            }
            ProjectError::Failed => Failure(5, "project_failed", "工程读取或解析失败。"),
            ProjectError::Conflict => {
                Failure(5, "write_conflict", "文件自读取后已改变，请重新读取。")
            }
            ProjectError::Busy => Failure(5, "project_busy", "此工程已有写入或构建任务。"),
        }
    }
}

#[derive(Debug)]
struct Exec {
    workspace: PathBuf,
    timeout: Duration,
    writable: Vec<String>,
    build: bool,
    jsonl: bool,
}

#[derive(Debug)]
enum Command {
    Doctor,
    Exec(Exec),
}

fn command(args: &[String]) -> Result<Command, Failure> {
    let mut args = args.iter().map(String::as_str);
    let verb = args.next().ok_or(INVALID)?;
    let mut workspace = None;
    let mut seconds = None;
    let mut output = None;
    let mut writable = Vec::new();
    let mut build = false;
    while let Some(arg) = args.next() {
        match arg {
            "--json" if output.is_none() => output = Some(false),
            "--jsonl" if output.is_none() && verb == "exec" => output = Some(true),
            "--workspace" if workspace.is_none() && verb == "exec" => {
                let path = args
                    .next()
                    .filter(|s| !s.is_empty() && !s.starts_with("--"))
                    .ok_or(INVALID)?;
                workspace = Some(PathBuf::from(path));
            }
            "--timeout-seconds" if seconds.is_none() && verb == "exec" => {
                let n = args
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .ok_or(INVALID)?;
                if !(1..=3600).contains(&n) {
                    return Err(INVALID);
                }
                seconds = Some(n);
            }
            "--allow-write" if verb == "exec" => {
                let path = args
                    .next()
                    .filter(|p| !p.trim().is_empty() && !p.starts_with("--"))
                    .ok_or(INVALID)?;
                writable.push(path.replace('\\', "/"));
            }
            "--build" if verb == "exec" && !build => build = true,
            _ => return Err(INVALID),
        }
    }
    match verb {
        "doctor" => Ok(Command::Doctor),
        "exec" => Ok(Command::Exec(Exec {
            workspace: workspace.ok_or(INVALID)?,
            timeout: Duration::from_secs(seconds.unwrap_or(120)),
            writable,
            build,
            jsonl: output.unwrap_or(false),
        })),
        _ => Err(INVALID),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    protocol_version: u8,
    request_id: String,
    project: String,
    task: String,
}

fn read_request(input: impl BufRead, jsonl: bool) -> Result<Request, Failure> {
    let bytes = if jsonl {
        stream::read_frame(input).map_err(|_| INVALID)?
    } else {
        let mut bytes = Vec::new();
        input
            .take(MAX_REQUEST + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID)?;
        bytes
    };
    if bytes.len() as u64 > MAX_REQUEST {
        return Err(INVALID);
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let req: Request = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if req.protocol_version != PROTOCOL
        || req.request_id.trim().is_empty()
        || req.request_id.len() > 256
        || req.request_id.chars().any(char::is_control)
        || req.project.trim().is_empty()
        || req.project.contains('\0')
        || req.task.trim().is_empty()
    {
        return Err(INVALID);
    }
    Ok(req)
}

#[derive(Default)]
struct Progress {
    changed: Vec<String>,
    pack: Option<&'static str>,
    compile: Option<&'static str>,
    artifacts: Vec<Value>,
    diagnostics: Vec<Value>,
}

impl Progress {
    fn summary(&self, failure: Option<Failure>) -> String {
        let written = if self.changed.is_empty() {
            "未写入文件".to_owned()
        } else {
            format!("已写入 {} 个文件", self.changed.len())
        };
        let stage = |status| match status {
            Some("passed") => "通过",
            Some("failed") => "失败",
            None if matches!(failure, Some(Failure(6 | 7, ..))) => "尚无结果",
            _ => "未执行",
        };
        let mut summary = format!(
            "{written}。回包{}，编译{}。",
            stage(self.pack),
            stage(self.compile)
        );
        if let Some(Failure(_, _, message)) = failure {
            summary.push_str(message);
        }
        summary
    }
}

struct Run {
    id: String,
    request_id: OnceLock<String>,
    parsed: AtomicBool,
    progress: Mutex<Progress>,
}

impl Run {
    fn new() -> Self {
        Self {
            id: format!("{:032x}", rand::random::<u128>()),
            request_id: OnceLock::new(),
            parsed: AtomicBool::new(false),
            progress: Mutex::default(),
        }
    }

    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn execute(
        &self,
        options: Exec,
        deadline: Instant,
        events: mpsc::Sender<Event>,
    ) -> Result<Value, Failure> {
        let request = read_request(io::stdin().lock(), options.jsonl)?;
        if options.jsonl {
            stream::watch_cancel(&self.id, &request.request_id);
        }
        let _ = self.request_id.set(request.request_id);
        let _ = events.send(Event::Start);
        let report = |stage, state| {
            let _ = events.send(Event::Progress(stage, state));
        };
        report("project", "started");
        let host = runtime::Host::locate()?;
        let write = !options.writable.is_empty();
        let mut permit = if write || options.build {
            runtime::authorize(write, options.build)?;
            Some(Permit::open(
                &options.workspace,
                &request.project,
                &options.writable,
            )?)
        } else {
            None
        };
        let profile = runtime::Profile::load()?;
        let snapshot = match &mut permit {
            Some(permit) => permit.load()?,
            None => cli_project::load(&options.workspace, &request.project, &host.tools)?,
        };
        self.parsed.store(snapshot.parsed, Ordering::Relaxed);
        report("project", "passed");
        check_stop(deadline)?;
        report("model", "started");
        let answer = host.analyze(
            profile,
            &request.project,
            &request.task,
            snapshot,
            &options.writable,
        )?;
        report("model", "passed");
        let edits = answer["edits"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if !edits.is_empty() {
            let permit = permit.as_ref().filter(|_| write).ok_or(DENIED)?;
            // Serialize the commit with the final receipt, including timeout and Ctrl+C.
            let mut progress = self.progress();
            runtime::authorize(true, options.build)?;
            check_stop(deadline)?;
            report("write", "started");
            permit.commit(edits, &mut progress.changed)?;
            report("write", "passed");
        }
        if options.build {
            runtime::authorize(false, true)?;
            check_stop(deadline)?;
            let output = env::temp_dir().join(format!("eaicoding-build-{}", self.id));
            if !output.is_absolute() {
                return Err(INTERNAL);
            }
            let project = permit.as_ref().ok_or(DENIED)?.root();
            report("pack", "started");
            let result = cli_build::run(project, &host.tools, &output, |stage, status, path| {
                let mut progress = self.progress();
                match stage {
                    "pack" => progress.pack = Some(status),
                    "compile" => progress.compile = Some(status),
                    _ => return,
                }
                if let Some(path) = path {
                    progress.artifacts.push(json!({"kind":stage, "path":path}));
                }
                report(stage, status);
                if stage == "pack" && status == "passed" {
                    report("compile", "started");
                }
            });
            if let Err(err) = result {
                self.progress()
                    .diagnostics
                    .push(json!({"code":err.code, "message":err.message}));
                let code = if err.code == "build_unavailable" {
                    3
                } else {
                    5
                };
                return Err(Failure(
                    code,
                    err.code,
                    "工程构建失败，请查看 diagnostics。",
                ));
            }
            let progress = self.progress();
            if progress.pack != Some("passed") || progress.compile != Some("passed") {
                return Err(INTERNAL);
            }
        }
        Ok(answer)
    }

    fn response(&self, result: Result<Value, Failure>, controlled: bool) -> (u8, Value) {
        let failure = result.as_ref().err().copied();
        let (code, status, error) = match failure {
            None => (0, "succeeded", Value::Null),
            Some(Failure(exit, name, message)) => {
                let status = match exit {
                    4 => "denied",
                    6 => "timed_out",
                    7 => "cancelled",
                    _ => "failed",
                };
                (exit, status, json!({"code": name, "message": message}))
            }
        };
        let mut answer = result.unwrap_or_else(|_| json!({"summary":"", "evidence":[]}));
        let progress = self.progress();
        let parse = if self.parsed.load(Ordering::Relaxed) {
            "passed"
        } else {
            "not_run"
        };
        let mut receipt = json!({
            "protocolVersion": PROTOCOL, "requestId": self.request_id.get(),
            "runId":self.id, "status": status,
            "summary": answer["summary"].take(), "evidence": answer["evidence"].take(),
            "truncated": answer["truncated"].as_bool().unwrap_or(false),
            "changedFiles": progress.changed,
            "checks": {"parse":parse, "pack":progress.pack.unwrap_or("not_run"),
                "compile":progress.compile.unwrap_or("not_run")},
            "artifacts":progress.artifacts, "diagnostics":progress.diagnostics,
            "error": error,
        });
        if controlled {
            // The model answers before the host commits or builds.
            if failure.is_none() {
                receipt["modelSummary"] = receipt["summary"].take();
            }
            receipt["summary"] = Value::String(progress.summary(failure));
        }
        (code, receipt)
    }
}

static CANCELLED: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn install_interrupt_handler() -> Result<(), Failure> {
    // The handler runs on a separate Windows thread. Only the main thread writes the result.
    unsafe extern "system" fn interrupt(kind: u32) -> i32 {
        if matches!(kind, 0 | 1) {
            CANCELLED.store(true, Ordering::Relaxed);
            return 1;
        }
        0
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: unsafe extern "system" fn(u32) -> i32, add: i32) -> i32;
    }
    // A detached caller can supply pipes without allocating a console.
    if unsafe { SetConsoleCtrlHandler(interrupt, 1) } == 0
        && io::Error::last_os_error().raw_os_error() != Some(6)
    {
        return Err(INTERNAL);
    }
    Ok(())
}

fn check_stop(deadline: Instant) -> Result<(), Failure> {
    if CANCELLED.load(Ordering::Relaxed) {
        return Err(Failure(7, "cancelled", "调用方已取消任务。"));
    }
    if Instant::now() >= deadline {
        return Err(Failure(6, "timed_out", "任务超过时限。"));
    }
    Ok(())
}

fn run(run: &Arc<Run>, options: Exec) -> Result<Value, Failure> {
    #[cfg(windows)]
    install_interrupt_handler()?;
    // Join before spawning any parser or model process. Keep the sole job handle until
    // process exit: closing it earlier would also terminate this CLI before it wrote JSON.
    #[cfg(windows)]
    std::mem::forget(ProcessTree::attach(std::process::id()).map_err(|_| INTERNAL)?);
    let deadline = Instant::now() + options.timeout;
    let worker = Arc::clone(run);
    let jsonl = options.jsonl;
    let (sender, events) = mpsc::channel();
    let handle = std::thread::spawn(move || worker.execute(options, deadline, sender));
    loop {
        check_stop(deadline)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        match events.recv_timeout(remaining.min(Duration::from_millis(20))) {
            Ok(event) if jsonl => event.write(&run.id, run.request_id.get().ok_or(INTERNAL)?)?,
            Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {}
            // Only the worker owns the sender. Drain its events before the final receipt.
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return handle.join().unwrap_or(Err(INTERNAL));
            }
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.as_slice() == ["--help"] || args.as_slice() == ["-h"] {
        println!("{HELP}");
        return ExitCode::SUCCESS;
    }
    if args.as_slice() == ["--version"] {
        println!(
            "EAiCoding CLI {} (protocol {PROTOCOL})",
            env!("CARGO_PKG_VERSION")
        );
        return ExitCode::SUCCESS;
    }
    let state = Arc::new(Run::new());
    let mut jsonl = false;
    let (code, mut output) = match command(&args) {
        Ok(Command::Doctor) => match runtime::Host::locate() {
            Ok(host) => (0, host.doctor()),
            Err(error) => state.response(Err(error), false),
        },
        Ok(Command::Exec(options)) => {
            jsonl = options.jsonl;
            let controlled = options.build || !options.writable.is_empty();
            state.response(run(&state, options), controlled)
        }
        Err(error) => state.response(Err(error), false),
    };
    if jsonl {
        output["type"] = "result".into();
    }
    if stream::write_json(&output).is_err() {
        return ExitCode::from(5);
    }
    ExitCode::from(code)
}
