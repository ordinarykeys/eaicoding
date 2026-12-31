use super::{cli_project, Failure, DENIED, INTERNAL, PROTOCOL};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const NO_PROFILE: Failure = Failure(
    3,
    "model_not_configured",
    "请配置 EAICODING_BASE_URL、EAICODING_MODEL 和 EAICODING_API_KEY。",
);
const NO_RUNTIME: Failure = Failure(3, "runtime_unavailable", "找不到配套的命令行运行时。");
const BAD_RESPONSE: Failure = Failure(5, "invalid_response", "未收到有效的模型分析结果。");

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    base_url: String,
    model: String,
}

pub(super) struct Profile {
    settings: Settings,
    key: String,
}

fn valid_endpoint(base: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base) else {
        return false;
    };
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    (url.scheme() == "https" || (url.scheme() == "http" && local))
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn config_dir() -> Option<PathBuf> {
    let root = PathBuf::from(env::var_os("LOCALAPPDATA")?);
    root.is_absolute()
        .then(|| root.join("com.eaicoding.desktop"))
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    allow_write: bool,
    allow_build: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            allow_write: true,
            allow_build: true,
        }
    }
}

impl Policy {
    fn load() -> Result<Self, Failure> {
        // Policy is independent of model settings, even when those come from env.
        let path = config_dir().ok_or(DENIED)?.join("cli-policy.json");
        match fs::read(path) {
            Ok(bytes) => {
                serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                    .map_err(|_| DENIED)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err(DENIED),
        }
    }
}

pub(super) fn authorize(write: bool, build: bool) -> Result<(), Failure> {
    let policy = Policy::load()?;
    if (write && !policy.allow_write) || (build && !policy.allow_build) {
        return Err(DENIED);
    }
    Ok(())
}

impl Profile {
    pub(super) fn load() -> Result<Self, Failure> {
        // Never read authentication settings from the target project or task.
        let settings = match (env::var("EAICODING_BASE_URL"), env::var("EAICODING_MODEL")) {
            (Ok(base_url), Ok(model)) => Settings { base_url, model },
            (Err(env::VarError::NotPresent), Err(env::VarError::NotPresent)) => {
                let file = config_dir().ok_or(NO_PROFILE)?.join("cli.json");
                let bytes = fs::read(file).map_err(|_| NO_PROFILE)?;
                serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                    .map_err(|_| NO_PROFILE)?
            }
            _ => return Err(NO_PROFILE),
        };
        let key = env::var("EAICODING_API_KEY").map_err(|_| NO_PROFILE)?;
        if !valid_endpoint(&settings.base_url)
            || settings.model.trim().is_empty()
            || key.trim().is_empty()
            || key.chars().any(char::is_control)
        {
            return Err(NO_PROFILE);
        }
        Ok(Self { settings, key })
    }
}

pub(super) struct Host {
    runtime: PathBuf,
    pub(super) tools: PathBuf,
}

impl Host {
    pub(super) fn locate() -> Result<Self, Failure> {
        let exe = env::current_exe().map_err(|_| NO_RUNTIME)?;
        let root = exe.parent().and_then(Path::parent).ok_or(NO_RUNTIME)?;
        let runtime = root.join("model-runtime");
        let mut tools = root.join("eagent-tools");
        // The development output is target/bin; packaged apps carry their own resources.
        if !tools.exists()
            && root.file_name().is_some_and(|name| name == "target")
            && root.parent() == Some(Path::new(env!("CARGO_MANIFEST_DIR")))
        {
            tools = root.parent().unwrap().join("resources/eagent-tools");
        }
        Ok(Self { runtime, tools })
    }

    fn runtime_ready(&self) -> bool {
        self.runtime.join("node.exe").is_file() && self.runtime.join("cli.cjs").is_file()
    }

    pub(super) fn doctor(&self) -> Value {
        let runtime = self.runtime_ready();
        let configured = Profile::load().is_ok();
        let parser = cli_project::binary_ready(&self.tools);
        let policy = Policy::load().ok();
        let ready = runtime && configured;
        json!({
            "protocolVersion": PROTOCOL, "version": env!("CARGO_PKG_VERSION"), "status": "succeeded",
            "ready": ready, "runtime": runtime, "modelConfigured": configured,
            "tools": {"parser": parser, "ecl": self.tools.join("ecl/ecl.exe").is_file()},
            "capabilities": {"text":ready, "binary":ready && parser,
                "write": ready && policy.as_ref().is_some_and(|p| p.allow_write),
                "build": ready && policy.is_some_and(|p| p.allow_build) && tauri_app_lib::cli_build::ready(&self.tools)},
        })
    }

    pub(super) fn analyze(
        &self,
        profile: Profile,
        project: &str,
        task: &str,
        snapshot: cli_project::Snapshot,
        writable: &[String],
    ) -> Result<Value, Failure> {
        if !self.runtime_ready() {
            return Err(NO_RUNTIME);
        }
        let mut cmd = Command::new(self.runtime.join("node.exe"));
        cmd.arg(self.runtime.join("cli.cjs"))
            .current_dir(&self.runtime)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear();
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(value) = env::var_os(name) {
                cmd.env(name, value);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd.spawn().map_err(|_| NO_RUNTIME)?;
        let input = json!({
            "task":task, "project":project, "model":profile.settings.model,
            "baseUrl":profile.settings.base_url, "apiKey":profile.key,
            "files":snapshot.files, "truncated":snapshot.truncated,
            "writable":writable,
        });
        {
            let mut stdin = std::io::BufWriter::new(child.stdin.take().ok_or(INTERNAL)?);
            serde_json::to_writer(&mut stdin, &input).map_err(|_| BAD_RESPONSE)?;
            stdin.flush().map_err(|_| BAD_RESPONSE)?;
        }
        let mut output = String::new();
        child
            .stdout
            .take()
            .ok_or(INTERNAL)?
            .take(1024 * 1024)
            .read_to_string(&mut output)
            .map_err(|_| BAD_RESPONSE)?;
        let status = child.wait().map_err(|_| INTERNAL)?;
        let mut result: Value = serde_json::from_str(&output).map_err(|_| BAD_RESPONSE)?;
        if let Some(error) = result["error"].as_str() {
            return Err(match error {
                "tool_denied" => DENIED,
                "model_failed" => {
                    Failure(5, "model_failed", "模型请求失败，请检查地址、模型和凭据。")
                }
                _ => BAD_RESPONSE,
            });
        }
        if !status.success()
            || result["summary"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
            || !result["evidence"].is_array()
            || (!writable.is_empty() && !result["edits"].is_array())
            || output.contains(&profile.key)
        {
            return Err(BAD_RESPONSE);
        }
        result["truncated"] = Value::Bool(snapshot.truncated || result["truncated"] == true);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn permit_plain_http_only_on_loopback() {
        for url in [
            "https://example.org/v1",
            "http://127.0.0.1:1234/v1",
            "http://[::1]/v1",
        ] {
            assert!(valid_endpoint(url));
        }
        for url in [
            "file:///app",
            "http://example.org/v1",
            "https://user@example.org",
            "https://example.org?key=x",
        ] {
            assert!(!valid_endpoint(url));
        }
    }
}
