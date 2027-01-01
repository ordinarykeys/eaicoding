//! Agent-owned PTYs. UI workspace terminals never enter this registry.
//! Native dispatch must validate agentPermission + scopeId before these commands.
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    thread::JoinHandle,
};
use tauri::AppHandle;

const MAX_TERMINALS: usize = 6;
const MAX_PER_SCOPE: usize = 3;
const OUTPUT_CAPACITY: usize = 1024 * 1024;
const MAX_READ: usize = 64 * 1024;
const MAX_INPUT: usize = 64 * 1024;
const DEFAULT_EXECUTABLE: &str = "powershell.exe";
const DEFAULT_ARGS: [&str; 2] = ["-NoLogo", "-NoProfile"];

#[derive(Default)]
struct ScopeLease {
    active: AtomicBool,
}
struct Scoped<T> {
    scope: String,
    lease: Arc<ScopeLease>,
    value: T,
}
struct Registry<T> {
    scopes: HashMap<String, Arc<ScopeLease>>,
    entries: HashMap<String, Scoped<T>>,
}
impl<T> Default for Registry<T> {
    fn default() -> Self {
        Self {
            scopes: HashMap::new(),
            entries: HashMap::new(),
        }
    }
}
impl<T> Registry<T> {
    fn open_scope(&mut self, scope: &str) -> Result<(), String> {
        if scope.is_empty() || scope.len() > 256 {
            return Err("无效终端作用域".into());
        }
        if self.scopes.contains_key(scope) {
            return Ok(());
        }
        if self.entries.values().any(|entry| entry.scope == scope) {
            return Err("旧终端尚未完成清理".into());
        }
        self.scopes.insert(
            scope.into(),
            Arc::new(ScopeLease {
                active: AtomicBool::new(true),
            }),
        );
        Ok(())
    }
    fn lease(&self, scope: &str) -> Result<Arc<ScopeLease>, String> {
        self.scopes
            .get(scope)
            .filter(|lease| lease.active.load(Ordering::Acquire))
            .cloned()
            .ok_or_else(|| "Agent 终端作用域已失效".into())
    }
    fn check_lease(&self, scope: &str, lease: &Arc<ScopeLease>) -> Result<(), String> {
        if Arc::ptr_eq(&self.lease(scope)?, lease) {
            Ok(())
        } else {
            Err("终端作用域权限已改变，原调用失效".into())
        }
    }
    fn check_capacity(&self, scope: &str) -> Result<(), String> {
        if self.entries.len() >= MAX_TERMINALS {
            return Err("最多保留 6 个 Agent 终端，请先关闭不用的终端".into());
        }
        if self
            .entries
            .values()
            .filter(|entry| entry.scope == scope)
            .count()
            >= MAX_PER_SCOPE
        {
            return Err("每个 Agent 作用域最多保留 3 个终端".into());
        }
        Ok(())
    }
    fn owned(&self, scope: &str, id: &str) -> Result<&Scoped<T>, String> {
        let lease = self.lease(scope)?;
        self.entries
            .get(id)
            .filter(|entry| entry.scope == scope && Arc::ptr_eq(&entry.lease, &lease))
            .ok_or_else(|| "此 Agent 作用域中没有该终端".into())
    }
    fn revoke(&mut self, scope: &str) {
        if let Some(lease) = self.scopes.remove(scope) {
            lease.active.store(false, Ordering::Release);
        }
    }
    fn next_id(&self) -> String {
        loop {
            let id = opaque_id();
            if !self.entries.contains_key(&id) {
                return id;
            }
        }
    }
}
fn opaque_id() -> String {
    format!("at_{:032x}", rand::random::<u128>())
}
static TERMINALS: LazyLock<Mutex<Registry<Arc<AgentTerminal>>>> =
    LazyLock::new(|| Mutex::new(Registry::default()));

/// Called by native scope.open (including read-only scopes, for read/list).
/// Never call session_permissions while holding TERMINALS: permission lifecycle owns lock order.
pub(crate) fn open_scope(scope: &str) -> Result<(), String> {
    TERMINALS
        .lock()
        .map_err(|_| "终端注册表无法锁定")?
        .open_scope(scope)
}
/// Revoke first, then synchronously terminate and join every owned PTY.
/// Retry is safe after a cleanup error; failed entries remain charged to the quota.
pub(crate) fn close_scope(scope: &str) -> Result<usize, String> {
    let entries = {
        let mut registry = TERMINALS.lock().map_err(|_| "终端注册表无法锁定")?;
        registry.revoke(scope);
        registry
            .entries
            .iter()
            .filter(|(_, entry)| entry.scope == scope)
            .map(|(id, entry)| (id.clone(), entry.value.clone()))
            .collect::<Vec<_>>()
    };
    let mut closed = 0;
    let mut errors = Vec::new();
    for (id, terminal) in entries {
        match terminal.close() {
            Ok(()) => {
                TERMINALS
                    .lock()
                    .map_err(|_| "终端注册表无法锁定")?
                    .entries
                    .remove(&id);
                closed += 1;
            }
            Err(error) => errors.push(format!("{id}: {error}")),
        }
    }
    if errors.is_empty() {
        Ok(closed)
    } else {
        Err(errors.join("；"))
    }
}

/// UTF-8 bytes after incremental decoding. Offsets address this decoded stream,
/// including U+FFFD for invalid source bytes; incomplete code points wait for the next chunk.
struct OutputBuffer {
    bytes: VecDeque<u8>,
    pending: Vec<u8>,
    base: u64,
    end: u64,
    capacity: usize,
}
impl OutputBuffer {
    fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            pending: Vec::new(),
            base: 0,
            end: 0,
            capacity: capacity.max(4),
        }
    }
    fn text(&mut self, text: &str) {
        self.bytes.extend(text.as_bytes());
        self.end += text.len() as u64;
        while self.bytes.len() > self.capacity
            || self.bytes.front().is_some_and(|byte| byte & 0xc0 == 0x80)
        {
            self.bytes.pop_front();
            self.base += 1;
        }
    }
    fn push(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    let text = text.to_owned();
                    self.pending.clear();
                    self.text(&text);
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    let text = String::from_utf8_lossy(&self.pending[..valid]).into_owned();
                    let invalid = error.error_len();
                    self.pending.drain(..valid + invalid.unwrap_or(0));
                    self.text(&text);
                    if invalid.is_some() {
                        self.text("�");
                    } else {
                        break;
                    }
                }
            }
        }
    }
    fn finish(&mut self) {
        if !self.pending.is_empty() {
            self.pending.clear();
            self.text("�");
        }
    }
    fn read(&self, requested: u64, limit: usize) -> Result<OutputPage, String> {
        if requested > self.end {
            return Err("输出 offset 超过当前 end_offset".into());
        }
        let retained: Vec<u8> = self.bytes.iter().copied().collect();
        let text = std::str::from_utf8(&retained).map_err(|_| "终端缓冲编码错误")?;
        let mut start = requested.max(self.base).saturating_sub(self.base) as usize;
        while !text.is_char_boundary(start) {
            start += 1;
        }
        let mut end = (start + limit.clamp(4, MAX_READ)).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let offset = self.base + start as u64;
        let next_offset = self.base + end as u64;
        Ok(OutputPage {
            data: text[start..end].into(),
            offset,
            next_offset,
            truncated: requested < self.base,
            dropped_bytes: self.base.saturating_sub(requested),
            offset_adjusted: offset != requested.max(self.base),
            has_more: next_offset < self.end,
        })
    }
}
#[derive(Serialize)]
struct OutputPage {
    data: String,
    offset: u64,
    next_offset: u64,
    truncated: bool,
    dropped_bytes: u64,
    offset_adjusted: bool,
    has_more: bool,
}
/// Minimal terminal protocol replies for a headless PTY. ConPTY waits for DSR
/// during startup, before it can deliver a PowerShell prompt. Keep the parser
/// across reads because a CSI query can be split at any output byte boundary.
#[derive(Default)]
struct TerminalProtocol {
    sequence: Vec<u8>,
}
impl TerminalProtocol {
    fn replies(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut replies = Vec::new();
        for &byte in bytes {
            if byte == 0x1b {
                self.sequence.clear();
                self.sequence.push(byte);
                continue;
            }
            if self.sequence == [0x1b] {
                if byte == b'[' {
                    self.sequence.push(byte);
                } else {
                    self.sequence.clear();
                }
                continue;
            }
            if self.sequence.is_empty() {
                continue;
            }
            if (0x20..=0x3f).contains(&byte) && self.sequence.len() < 32 {
                self.sequence.push(byte);
                continue;
            }
            self.sequence.push(byte);
            let response: &[u8] = match self.sequence.as_slice() {
                b"\x1b[6n" => b"\x1b[1;1R",
                b"\x1b[?6n" => b"\x1b[?1;1R",
                b"\x1b[5n" => b"\x1b[0n",
                b"\x1b[c" | b"\x1b[0c" => b"\x1b[?1;2c",
                b"\x1b[>c" | b"\x1b[>0c" => b"\x1b[>0;0;0c",
                _ => b"",
            };
            replies.extend_from_slice(response);
            self.sequence.clear();
        }
        replies
    }
}

struct OutputState {
    buffer: OutputBuffer,
    status: &'static str,
    exit_code: Option<u32>,
    complete: bool,
    error: Option<String>,
}
impl Default for OutputState {
    fn default() -> Self {
        Self {
            buffer: OutputBuffer::new(OUTPUT_CAPACITY),
            status: "running",
            exit_code: None,
            complete: false,
            error: None,
        }
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct TerminalInfo {
    terminal_id: String,
    executable: String,
    args: Vec<String>,
    cwd: String,
    cols: u16,
    rows: u16,
    status: &'static str,
    #[serde(rename = "exitCode")]
    exit_code: Option<u32>,
    base_offset: u64,
    end_offset: u64,
    output_complete: bool,
    encoding: &'static str,
    error: Option<String>,
}
#[derive(Serialize)]
pub struct TerminalRead {
    #[serde(flatten)]
    terminal: TerminalInfo,
    #[serde(flatten)]
    page: OutputPage,
}
#[derive(Serialize)]
pub struct TerminalWrite {
    terminal: TerminalInfo,
    written_bytes: usize,
}
struct Lifetime {
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    reader: JoinHandle<()>,
    waiter: JoinHandle<()>,
}
struct AgentTerminal {
    info: TerminalInfo,
    lease: Arc<ScopeLease>,
    output: Arc<Mutex<OutputState>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    tree: Arc<Mutex<Option<crate::process_tree::ProcessTree>>>,
    lifetime: Mutex<Option<Lifetime>>,
    closed: AtomicBool,
}
impl AgentTerminal {
    fn info(&self) -> Result<TerminalInfo, String> {
        let output = self.output.lock().map_err(|_| "终端输出无法锁定")?;
        Ok(self.info_from_output(&output))
    }
    fn info_from_output(&self, output: &OutputState) -> TerminalInfo {
        let mut info = self.info.clone();
        info.status = if self.closed.load(Ordering::Acquire) {
            "closed"
        } else {
            output.status
        };
        info.exit_code = output.exit_code;
        info.base_offset = output.buffer.base;
        info.end_offset = output.buffer.end;
        info.output_complete = output.complete;
        info.error = output.error.clone();
        info
    }
    fn close(&self) -> Result<(), String> {
        let mut lifetime = self.lifetime.lock().map_err(|_| "终端生命周期无法锁定")?;
        self.closed.store(true, Ordering::Release);
        let mut tree = self.tree.lock().map_err(|_| "终端进程树无法锁定")?;
        if let Some(job) = tree.as_ref() {
            job.terminate_and_wait()?;
        }
        tree.take();
        drop(tree);
        self.writer.lock().map_err(|_| "终端输入无法锁定")?.take();
        if let Some(lifetime) = lifetime.take() {
            lifetime
                .master
                .lock()
                .map_err(|_| "终端主设备无法锁定")?
                .take();
            lifetime.waiter.join().map_err(|_| "终端退出监视线程中断")?;
            lifetime.reader.join().map_err(|_| "终端输出线程中断")?;
        }
        Ok(())
    }
}
impl Drop for AgentTerminal {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn current_lease(scope: &str) -> Result<Arc<ScopeLease>, String> {
    TERMINALS
        .lock()
        .map_err(|_| "终端注册表无法锁定")?
        .lease(scope)
}
async fn capture_scope_lease_before<F>(
    scope: &str,
    permission_check: F,
) -> Result<Arc<ScopeLease>, String>
where
    F: Future<Output = Result<(), String>>,
{
    let lease = current_lease(scope)?;
    permission_check.await?;
    Ok(lease)
}
fn owned_terminal(scope: &str, id: &str) -> Result<Arc<AgentTerminal>, String> {
    Ok(TERMINALS
        .lock()
        .map_err(|_| "终端注册表无法锁定")?
        .owned(scope, id)?
        .value
        .clone())
}
fn check_enabled(config: &Value, executable: &str) -> Result<(), String> {
    if config["commandsEnabled"] != true {
        return Err("命令执行未启用，Agent 终端不可启动或写入".into());
    }
    let allowed = config["allowedExecutables"]
        .as_array()
        .is_some_and(|values| {
            values.iter().any(|value| {
                value.as_str().is_some_and(|value| {
                    if cfg!(windows) {
                        value.eq_ignore_ascii_case(executable)
                    } else {
                        value == executable
                    }
                })
            })
        });
    if !allowed {
        return Err(format!("终端程序不在用户白名单中：{executable}"));
    }
    Ok(())
}
fn launch_arguments(
    executable: Option<String>,
    args: Option<Vec<String>>,
) -> Result<(String, Vec<String>), String> {
    let executable = executable.unwrap_or_else(|| DEFAULT_EXECUTABLE.into());
    if executable.trim().is_empty() || executable.contains('\0') || executable.len() > 32768 {
        return Err("无效终端 executable".into());
    }
    let args = args.unwrap_or_else(|| {
        if executable.eq_ignore_ascii_case(DEFAULT_EXECUTABLE) {
            DEFAULT_ARGS.iter().map(|arg| (*arg).into()).collect()
        } else {
            Vec::new()
        }
    });
    if args.len() > 256
        || args.iter().any(|arg| arg.contains('\0'))
        || args.iter().map(String::len).sum::<usize>() > MAX_INPUT
    {
        return Err("终端参数过多、过长或含 NUL 字符".into());
    }
    Ok((executable, args))
}
fn directory(root: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    if !Path::new(root).is_absolute() {
        return Err("终端工作区必须是绝对目录".into());
    }
    let root = Path::new(root)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let cwd = root
        .join(cwd.unwrap_or("."))
        .canonicalize()
        .map_err(|error| error.to_string())?;
    #[cfg(windows)]
    let inside = PathBuf::from(cwd.to_string_lossy().to_lowercase())
        .starts_with(PathBuf::from(root.to_string_lossy().to_lowercase()));
    #[cfg(not(windows))]
    let inside = cwd.starts_with(&root);
    if !root.is_dir() || !cwd.is_dir() || !inside {
        return Err("终端 cwd 必须在当前工作区内".into());
    }
    Ok(cwd)
}

#[tauri::command]
pub async fn agent_terminal_open(
    app: AppHandle,
    scope_id: String,
    workspace_root: String,
    executable: Option<String>,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    request_id: Option<String>,
    agent_permission: Option<Value>,
) -> Result<TerminalInfo, String> {
    let lease = capture_scope_lease_before(&scope_id, async {
        if let Some(permission) = agent_permission {
            crate::session_permissions::check_invoke_deferred(
                "agent_terminal_open",
                serde_json::json!({
                    "agentPermission": permission,
                    "scopeId": scope_id,
                    "workspaceRoot": workspace_root,
                    "executable": executable,
                    "args": args,
                    "cwd": cwd,
                    "cols": cols,
                    "rows": rows,
                }),
            )
            .await?;
        }
        Ok(())
    })
    .await?;
    crate::task_cancel::cancellable(request_id, async {
        let config = crate::agent_runtime::settings(&app).await?;
        let (executable, args) = launch_arguments(executable, args)?;
        check_enabled(&config, &executable)?;
        let cwd = directory(&workspace_root, cwd.as_deref())?;
        let cols = cols.unwrap_or(100).clamp(10, 500);
        let rows = rows.unwrap_or(30).clamp(2, 300);
        // Keep spawn + publication atomic with close_scope. No permission lock is acquired here.
        let mut registry = TERMINALS.lock().map_err(|_| "终端注册表无法锁定")?;
        registry.check_lease(&scope_id, &lease)?;
        registry.check_capacity(&scope_id)?;
        let id = registry.next_id();
        let terminal = spawn_terminal(&id, lease.clone(), executable, args, cwd, cols, rows)?;
        let info = terminal.info()?;
        registry.entries.insert(
            id,
            Scoped {
                scope: scope_id,
                lease,
                value: terminal,
            },
        );
        Ok(info)
    })
    .await
}
#[tauri::command]
pub async fn agent_terminal_read(
    scope_id: String,
    terminal_id: String,
    offset: Option<u64>,
    limit: Option<usize>,
    request_id: Option<String>,
) -> Result<TerminalRead, String> {
    crate::task_cancel::cancellable(request_id, async {
        let terminal = owned_terminal(&scope_id, &terminal_id)?;
        let output = terminal.output.lock().map_err(|_| "终端输出无法锁定")?;
        Ok(TerminalRead {
            terminal: terminal.info_from_output(&output),
            page: output
                .buffer
                .read(offset.unwrap_or(0), limit.unwrap_or(16 * 1024))?,
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_terminal_list(
    scope_id: String,
    request_id: Option<String>,
) -> Result<Vec<TerminalInfo>, String> {
    crate::task_cancel::cancellable(request_id, async {
        let registry = TERMINALS.lock().map_err(|_| "终端注册表无法锁定")?;
        registry.lease(&scope_id)?;
        let mut terminals = registry
            .entries
            .values()
            .filter(|entry| entry.scope == scope_id)
            .map(|entry| entry.value.info())
            .collect::<Result<Vec<_>, _>>()?;
        terminals.sort_by(|a, b| a.terminal_id.cmp(&b.terminal_id));
        Ok(terminals)
    })
    .await
}
#[tauri::command]
pub async fn agent_terminal_write(
    app: AppHandle,
    scope_id: String,
    terminal_id: String,
    data: String,
    request_id: Option<String>,
) -> Result<TerminalWrite, String> {
    let terminal = owned_terminal(&scope_id, &terminal_id)?;
    let lease = current_lease(&scope_id)?;
    if data.len() > MAX_INPUT {
        return Err("单次终端输入不能超过 64 KiB".into());
    }
    crate::task_cancel::cancellable(request_id, async {
        let config = crate::agent_runtime::settings(&app).await?;
        check_enabled(&config, &terminal.info.executable)?;
        TERMINALS
            .lock()
            .map_err(|_| "终端注册表无法锁定")?
            .check_lease(&scope_id, &lease)?;
        if !Arc::ptr_eq(&lease, &terminal.lease) || terminal.closed.load(Ordering::Acquire) {
            return Err("终端已经关闭或权限已改变".into());
        }
        let mut writer = terminal.writer.lock().map_err(|_| "终端输入无法锁定")?;
        if !lease.active.load(Ordering::Acquire) || terminal.closed.load(Ordering::Acquire) {
            return Err("终端权限已失效".into());
        }
        let writer = writer.as_mut().ok_or("终端已退出")?;
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|error| error.to_string())?;
        Ok(TerminalWrite {
            terminal: terminal.info()?,
            written_bytes: data.len(),
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_terminal_close(
    scope_id: String,
    terminal_id: String,
    request_id: Option<String>,
) -> Result<TerminalInfo, String> {
    // Cleanup is intentionally not cancellable once dispatched.
    let _ = request_id;
    let terminal = owned_terminal(&scope_id, &terminal_id)?;
    terminal.close()?;
    TERMINALS
        .lock()
        .map_err(|_| "终端注册表无法锁定")?
        .entries
        .remove(&terminal_id);
    terminal.info()
}

#[cfg(not(windows))]
fn spawn_terminal(
    _id: &str,
    _lease: Arc<ScopeLease>,
    _executable: String,
    _args: Vec<String>,
    _cwd: PathBuf,
    _cols: u16,
    _rows: u16,
) -> Result<Arc<AgentTerminal>, String> {
    Err("Agent PTY 当前仅支持 Windows（需要可等待的进程树清理）".into())
}

#[cfg(windows)]
struct LaunchGate(std::os::windows::io::OwnedHandle);
#[cfg(windows)]
impl LaunchGate {
    fn new() -> Result<(Self, String), String> {
        use std::os::windows::io::FromRawHandle;
        let name = format!("Local\\EAiCoding-Agent-{}", opaque_id());
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let handle = unsafe {
            windows_sys::Win32::System::Threading::CreateEventW(
                std::ptr::null(),
                1,
                0,
                wide.as_ptr(),
            )
        };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok((
            Self(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle) }),
            name,
        ))
    }
    fn release(&self) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        if unsafe { windows_sys::Win32::System::Threading::SetEvent(self.0.as_raw_handle()) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }
}

#[cfg(windows)]
fn spawn_terminal(
    id: &str,
    lease: Arc<ScopeLease>,
    executable: String,
    args: Vec<String>,
    cwd: PathBuf,
    cols: u16,
    rows: u16,
) -> Result<Arc<AgentTerminal>, String> {
    use base64::Engine;
    let (gate, gate_name) = LaunchGate::new()?;
    let payload = base64::engine::general_purpose::STANDARD.encode(
        serde_json::to_vec(&serde_json::json!({ "executable": executable, "args": args }))
            .map_err(|error| error.to_string())?,
    );
    // Only this fixed bootstrap runs before job assignment. The user executable
    // and its arguments are decoded as data after the host signals the event.
    let script = format!("$ErrorActionPreference='Stop'; $g=[Threading.EventWaitHandle]::OpenExisting('{gate_name}'); if(-not $g.WaitOne(30000)){{exit 124}}; $g.Dispose(); $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{payload}')) | ConvertFrom-Json; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Text.UTF8Encoding]::new($false); $argv=@($p.args); & $p.executable @argv; if($null -ne $LASTEXITCODE){{exit $LASTEXITCODE}}; if($?){{exit 0}}; exit 1");
    let encoded: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let bootstrap = PathBuf::from(std::env::var_os("SystemRoot").ok_or("SystemRoot 不可用")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = CommandBuilder::new(bootstrap);
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-EncodedCommand",
        &base64::engine::general_purpose::STANDARD.encode(encoded),
    ]);
    let cwd_text = cwd.to_string_lossy();
    let shell_cwd = cwd_text
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| {
            cwd_text
                .strip_prefix(r"\\?\")
                .unwrap_or(&cwd_text)
                .to_string()
        });
    command.cwd(&shell_cwd);
    command.env("TERM", "xterm-256color");
    let pair = native_pty_system()
        .openpty(PtySize {
            cols,
            rows,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| error.to_string())?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| error.to_string())?;
    let writer = Arc::new(Mutex::new(Some(
        pair.master
            .take_writer()
            .map_err(|error| error.to_string())?,
    )));
    let output = Arc::new(Mutex::new(OutputState::default()));
    let read_output = output.clone();
    let reply_writer = writer.clone();
    let reader_thread = std::thread::Builder::new()
        .name("agent-pty-output".into())
        .spawn(move || {
            let mut bytes = [0u8; 8192];
            let mut protocol = TerminalProtocol::default();
            loop {
                match reader.read(&mut bytes) {
                    Ok(0) => break,
                    Ok(count) => {
                        if let Ok(mut output) = read_output.lock() {
                            output.buffer.push(&bytes[..count]);
                        } else {
                            break;
                        }
                        let replies = protocol.replies(&bytes[..count]);
                        if !replies.is_empty() {
                            let result = reply_writer
                                .lock()
                                .map_err(|_| "终端协议输入无法锁定".to_string())
                                .and_then(|mut writer| {
                                    let writer = writer.as_mut().ok_or("终端协议输入已关闭")?;
                                    writer
                                        .write_all(&replies)
                                        .and_then(|_| writer.flush())
                                        .map_err(|error| error.to_string())
                                });
                            if let Err(error) = result {
                                if let Ok(mut output) = read_output.lock() {
                                    output.error = Some(error);
                                }
                                break;
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break, // ConPTY commonly reports a broken pipe at EOF.
                }
            }
            if let Ok(mut output) = read_output.lock() {
                output.buffer.finish();
                output.complete = true;
            }
        })
        .map_err(|error| error.to_string())?;
    let spawned = pair
        .slave
        .spawn_command(command)
        .map_err(|error| error.to_string());
    drop(pair.slave);
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            drop(writer);
            drop(pair.master);
            let _ = reader_thread.join();
            return Err(error);
        }
    };
    let job = child
        .process_id()
        .ok_or_else(|| "终端进程 ID 不可用".into())
        .and_then(crate::process_tree::ProcessTree::attach);
    let job = match job {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            drop(writer);
            drop(pair.master);
            let _ = reader_thread.join();
            return Err(error);
        }
    };
    if let Err(error) = gate.release() {
        let _ = job.terminate_and_wait();
        drop(job);
        let _ = child.wait();
        drop(writer);
        drop(pair.master);
        let _ = reader_thread.join();
        return Err(error);
    }
    let tree = Arc::new(Mutex::new(Some(job)));
    let master = Arc::new(Mutex::new(Some(pair.master)));
    let wait_master = master.clone();
    let wait_tree = tree.clone();
    let wait_output = output.clone();
    let waiter = std::thread::Builder::new()
        .name("agent-pty-exit".into())
        .spawn(move || {
            // Keep the event alive until the bootstrap has opened and consumed it.
            let _gate = gate;
            let status = child.wait();
            let cleanup = match wait_tree.lock() {
                Ok(mut tree) => {
                    let result = tree
                        .as_ref()
                        .map(|job| job.terminate_and_wait())
                        .unwrap_or(Ok(()));
                    if result.is_ok() {
                        tree.take();
                    }
                    result
                }
                Err(_) => Err("终端进程树无法锁定".into()),
            };
            if let Ok(mut output) = wait_output.lock() {
                match status {
                    Ok(status) => {
                        output.exit_code = Some(status.exit_code());
                        output.status = "exited";
                    }
                    Err(error) => {
                        output.error = Some(error.to_string());
                        output.status = "failed";
                    }
                }
                if let Err(error) = cleanup {
                    output.error = Some(error);
                    output.status = "failed";
                }
            }
            if let Ok(mut master) = wait_master.lock() {
                master.take();
            }
        });
    let waiter = match waiter {
        Ok(waiter) => waiter,
        Err(error) => {
            if let Ok(mut tree) = tree.lock() {
                if let Some(job) = tree.as_ref() {
                    let _ = job.terminate_and_wait();
                }
                tree.take();
            }
            drop(writer);
            if let Ok(mut master) = master.lock() {
                master.take();
            }
            let _ = reader_thread.join();
            return Err(error.to_string());
        }
    };
    Ok(Arc::new(AgentTerminal {
        info: TerminalInfo {
            terminal_id: id.into(),
            executable,
            args,
            cwd: shell_cwd,
            cols,
            rows,
            status: "running",
            exit_code: None,
            base_offset: 0,
            end_offset: 0,
            output_complete: false,
            encoding: "utf-8",
            error: None,
        },
        lease,
        output,
        writer,
        tree,
        lifetime: Mutex::new(Some(Lifetime {
            master,
            reader: reader_thread,
            waiter,
        })),
        closed: AtomicBool::new(false),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn deferred_permission_check_cannot_revive_a_reopened_scope() {
        let scope = format!("terminal-lease-test-{}", opaque_id());
        open_scope(&scope).unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let task_scope = scope.clone();
        let task = tokio::spawn(async move {
            capture_scope_lease_before(&task_scope, async move {
                entered_tx.send(()).unwrap();
                release_rx.await.map_err(|error| error.to_string())?;
                Ok(())
            })
            .await
        });

        entered_rx.await.unwrap();
        close_scope(&scope).unwrap();
        open_scope(&scope).unwrap();
        release_tx.send(()).unwrap();
        let stale_lease = task.await.unwrap().unwrap();
        let registry = TERMINALS.lock().unwrap();
        assert!(registry.check_lease(&scope, &stale_lease).is_err());
        drop(registry);
        close_scope(&scope).unwrap();
    }

    #[test]
    fn terminal_protocol_replies_survive_every_chunk_boundary() {
        let queries = b"text\x1b[6n\x1b[?6n\x1b[5n\x1b[c\x1b[0c\x1b[>c\x1b[>0c";
        let expected = b"\x1b[1;1R\x1b[?1;1R\x1b[0n\x1b[?1;2c\x1b[?1;2c\x1b[>0;0;0c\x1b[>0;0;0c";
        for split in 0..=queries.len() {
            let mut protocol = TerminalProtocol::default();
            let mut actual = protocol.replies(&queries[..split]);
            actual.extend(protocol.replies(&queries[split..]));
            assert_eq!(actual, expected, "split at {split}");
        }
        let mut protocol = TerminalProtocol::default();
        let actual: Vec<u8> = queries
            .iter()
            .flat_map(|byte| protocol.replies(&[*byte]))
            .collect();
        assert_eq!(actual, expected);
    }
    #[test]
    fn terminal_protocol_ignores_text_and_unknown_control_sequences() {
        let mut protocol = TerminalProtocol::default();
        assert!(protocol
            .replies(b"6n\x1b[31mred\x1b[0m\x1b]0;title\x07\x1b[99n")
            .is_empty());
        assert!(protocol
            .replies(b"\x1b[1234567890123456789012345678901234567890n")
            .is_empty());
        assert_eq!(protocol.replies(b"\x1b\x1b[6n"), b"\x1b[1;1R");
    }
    #[test]
    fn utf8_survives_every_chunk_boundary_and_limits() {
        let text = "中文🙂\r\nPTY café";
        for split in 0..=text.len() {
            let mut buffer = OutputBuffer::new(1024);
            buffer.push(&text.as_bytes()[..split]);
            buffer.push(&text.as_bytes()[split..]);
            buffer.finish();
            let mut offset = 0;
            let mut result = String::new();
            while offset < buffer.end {
                let page = buffer.read(offset, 4).unwrap();
                assert!(page.next_offset > offset);
                result.push_str(&page.data);
                offset = page.next_offset;
            }
            assert_eq!(result, text);
        }
    }
    #[test]
    fn ring_eviction_and_offsets_preserve_code_points() {
        let mut buffer = OutputBuffer::new(8);
        buffer.push("甲乙🙂AB".as_bytes());
        let page = buffer.read(0, 64).unwrap();
        assert!(page.truncated);
        assert_eq!(page.data, "🙂AB");
        assert_eq!(buffer.base, 6);
        assert_eq!(page.dropped_bytes, 6);
        assert_eq!(page.next_offset, 12);
        let adjusted = buffer.read(7, 4).unwrap();
        assert!(adjusted.offset_adjusted);
        assert_eq!(adjusted.offset, 10);
        assert_eq!(adjusted.data, "AB");
        assert!(buffer.read(13, 4).is_err());
    }
    #[test]
    fn invalid_and_incomplete_utf8_have_stable_decoded_offsets() {
        let mut buffer = OutputBuffer::new(64);
        buffer.push(&[b'A', 0xff, 0xe4]);
        assert_eq!(buffer.read(0, 64).unwrap().data, "A�");
        buffer.finish();
        assert_eq!(buffer.read(0, 64).unwrap().data, "A��");
        assert_eq!(buffer.end, 7);
    }
    #[test]
    fn ids_and_scope_leases_are_isolated_and_do_not_revive() {
        let mut registry = Registry::<u32>::default();
        registry.open_scope("one").unwrap();
        registry.open_scope("two").unwrap();
        let lease = registry.lease("one").unwrap();
        let id = registry.next_id();
        assert!(id.starts_with("at_"));
        assert_eq!(id.len(), 35);
        registry.entries.insert(
            id.clone(),
            Scoped {
                scope: "one".into(),
                lease: lease.clone(),
                value: 42,
            },
        );
        assert_eq!(registry.owned("one", &id).unwrap().value, 42);
        assert!(registry.owned("two", &id).is_err());
        assert!(registry.owned("one", "ui-terminal").is_err());
        registry.revoke("one");
        assert!(!lease.active.load(Ordering::Acquire));
        assert!(registry.owned("one", &id).is_err());
        assert!(registry.open_scope("one").is_err());
        registry.entries.clear();
        registry.open_scope("one").unwrap();
        assert!(registry.check_lease("one", &lease).is_err());
        let ids = (0..1024)
            .map(|_| opaque_id())
            .collect::<std::collections::HashSet<_>>();
        assert_eq!(ids.len(), 1024);
    }
    #[test]
    fn quota_and_command_policy_fail_closed() {
        let mut registry = Registry::<u32>::default();
        registry.open_scope("one").unwrap();
        let lease = registry.lease("one").unwrap();
        for value in 0..MAX_PER_SCOPE {
            let id = registry.next_id();
            registry.entries.insert(
                id,
                Scoped {
                    scope: "one".into(),
                    lease: lease.clone(),
                    value: value as u32,
                },
            );
        }
        assert!(registry.check_capacity("one").is_err());
        registry.open_scope("two").unwrap();
        let second = registry.lease("two").unwrap();
        for value in 0..MAX_PER_SCOPE {
            let id = registry.next_id();
            registry.entries.insert(
                id,
                Scoped {
                    scope: "two".into(),
                    lease: second.clone(),
                    value: value as u32,
                },
            );
        }
        assert!(registry.check_capacity("three").is_err());
        assert!(check_enabled(
            &serde_json::json!({"commandsEnabled":false,"allowedExecutables":["powershell.exe"]}),
            DEFAULT_EXECUTABLE
        )
        .is_err());
        assert!(check_enabled(
            &serde_json::json!({"commandsEnabled":true,"allowedExecutables":[]}),
            DEFAULT_EXECUTABLE
        )
        .is_err());
        assert!(check_enabled(
            &serde_json::json!({"commandsEnabled":true,"allowedExecutables":["powershell.exe"]}),
            DEFAULT_EXECUTABLE
        )
        .is_ok());
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "Starts a real Agent-owned ConPTY; run explicitly on the integration host"]
    fn powershell_prompt_input_exit_and_tree_cleanup() {
        use std::time::{Duration, Instant};
        let lease = Arc::new(ScopeLease {
            active: AtomicBool::new(true),
        });
        let terminal = spawn_terminal(
            "test-pty",
            lease,
            DEFAULT_EXECUTABLE.into(),
            DEFAULT_ARGS.iter().map(|arg| (*arg).into()).collect(),
            std::env::current_dir().unwrap(),
            100,
            30,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if terminal
                .output
                .lock()
                .unwrap()
                .buffer
                .read(0, MAX_READ)
                .unwrap()
                .data
                .contains("PS ")
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "PowerShell prompt did not appear"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        terminal
            .writer
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .write_all("Write-Output ('PTY_' + '中文_OK'); exit 7\r".as_bytes())
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if terminal.info().unwrap().status != "running" {
                break;
            }
            assert!(Instant::now() < deadline, "PowerShell did not exit");
            std::thread::sleep(Duration::from_millis(25));
        }
        terminal.close().unwrap();
        let info = terminal.info().unwrap();
        assert_eq!(info.exit_code, Some(7));
        assert!(info.output_complete);
        assert!(terminal
            .output
            .lock()
            .unwrap()
            .buffer
            .read(0, MAX_READ)
            .unwrap()
            .data
            .contains("PTY_中文_OK"));
        assert!(terminal.tree.lock().unwrap().is_none());
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "Starts a ConPTY and hidden child process; verifies scope cleanup on the integration host"]
    fn scope_close_waits_for_powershell_grandchildren() {
        use std::{
            os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
            time::{Duration, Instant},
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };
        struct Cleanup(String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = close_scope(&self.0);
            }
        }
        let scope = format!("pty-test-{}", opaque_id());
        open_scope(&scope).unwrap();
        let _cleanup = Cleanup(scope.clone());
        let lease = current_lease(&scope).unwrap();
        let script = "$child=Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 120') -WindowStyle Hidden -PassThru; Write-Output ('PTY_CHILD:' + $child.Id); Start-Sleep -Seconds 120";
        let terminal = spawn_terminal(
            "ignored-scope-test",
            lease.clone(),
            DEFAULT_EXECUTABLE.into(),
            vec![
                "-NoLogo".into(),
                "-NoProfile".into(),
                "-Command".into(),
                script.into(),
            ],
            std::env::current_dir().unwrap(),
            100,
            30,
        )
        .unwrap();
        let id = terminal.info.terminal_id.clone();
        TERMINALS.lock().unwrap().entries.insert(
            id.clone(),
            Scoped {
                scope: scope.clone(),
                lease,
                value: terminal.clone(),
            },
        );
        let deadline = Instant::now() + Duration::from_secs(20);
        let pid = loop {
            let text = terminal
                .output
                .lock()
                .unwrap()
                .buffer
                .read(0, MAX_READ)
                .unwrap()
                .data;
            if let Some(rest) = text.split("PTY_CHILD:").nth(1) {
                let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
                if let Ok(pid) = digits.parse::<u32>() {
                    break pid;
                }
            }
            assert!(
                Instant::now() < deadline,
                "child PID did not appear: {text}"
            );
            std::thread::sleep(Duration::from_millis(25));
        };
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!handle.is_null());
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        assert_eq!(close_scope(&scope).unwrap(), 1);
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            0,
            "child process still running after scope cleanup"
        );
        assert!(terminal.info().unwrap().output_complete);
        assert!(!TERMINALS.lock().unwrap().entries.contains_key(&id));
    }
}
