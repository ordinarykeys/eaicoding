//! Harness Windows caption menus, adapted to Tauri's native menu backend.
use tauri::{
    menu::{ContextMenu, Menu, MenuItem, PredefinedMenuItem},
    AppHandle, Emitter, LogicalPosition, Manager, WebviewWindow,
};

pub struct CaptionMenus {
    application: Menu<tauri::Wry>,
    edit: Menu<tauri::Wry>,
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let application = Menu::new(app)?;
    for (id, label) in [("about", "关于 EAiCoding"), ("updates", "检查更新…")] {
        application.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
        if id == "about" {
            application.append(&PredefinedMenuItem::separator(app)?)?;
        }
    }
    application.append(&PredefinedMenuItem::separator(app)?)?;
    application.append(&MenuItem::with_id(
        app,
        "exit",
        "退出 EAiCoding",
        true,
        None::<&str>,
    )?)?;

    let edit = Menu::new(app)?;
    for (id, label) in [
        ("edit-undo", "撤销\tCtrl+Z"),
        ("edit-redo", "重做\tCtrl+Y"),
        ("edit-cut", "剪切\tCtrl+X"),
        ("edit-copy", "复制\tCtrl+C"),
        ("edit-paste", "粘贴\tCtrl+V"),
        ("edit-delete", "删除"),
        ("edit-select-all", "全选\tCtrl+A"),
    ] {
        if id == "edit-cut" || id == "edit-select-all" {
            edit.append(&PredefinedMenuItem::separator(app)?)?;
        }
        // Display accelerators without registering a second global handler.
        edit.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
    }
    app.manage(CaptionMenus { application, edit });
    app.on_menu_event(|app, event| {
        let id = event.id.as_ref();
        if id.starts_with("edit-") {
            send_editing_key(app, id);
        } else if matches!(id, "about" | "updates" | "exit") {
            let _ = app.emit_to("main", "caption-menu-action", id);
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn show_caption_menu(
    window: WebviewWindow,
    name: String,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if window.label() != "main"
        || !x.is_finite()
        || !y.is_finite()
        || !(0.0..=100_000.0).contains(&x)
        || !(0.0..=100_000.0).contains(&y)
    {
        return Err("无效菜单位置".into());
    }
    let menus = window.state::<CaptionMenus>();
    let menu = match name.as_str() {
        "application" => &menus.application,
        "edit" => &menus.edit,
        _ => return Err("未知菜单".into()),
    };
    menu.popup_at(window.as_ref().window().clone(), LogicalPosition::new(x, y))
        .map_err(|e| format!("无法打开菜单：{e}"))
}

#[tauri::command]
pub fn exit_application(app: AppHandle) {
    app.exit(0);
}

#[cfg(windows)]
fn send_editing_key(app: &AppHandle, id: &str) {
    use windows_sys::Win32::UI::{
        Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_KEYBOARD, KEYEVENTF_KEYUP, VK_CONTROL},
        WindowsAndMessaging::GetForegroundWindow,
    };
    let (key, control) = match id {
        "edit-undo" => (0x5A, true),
        "edit-redo" => (0x59, true),
        "edit-cut" => (0x58, true),
        "edit-copy" => (0x43, true),
        "edit-paste" => (0x56, true),
        "edit-delete" => (0x2E, false),
        "edit-select-all" => (0x41, true),
        _ => return,
    };
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        // Never send simulated input to a different application.
        if GetForegroundWindow() != hwnd.0 as _ {
            return;
        }
        let mut inputs: Vec<INPUT> = Vec::new();
        let mut key_event = |key, flags| {
            let mut input: INPUT = std::mem::zeroed();
            input.r#type = INPUT_KEYBOARD;
            input.Anonymous.ki.wVk = key;
            input.Anonymous.ki.dwFlags = flags;
            inputs.push(input);
        };
        if control {
            key_event(VK_CONTROL, 0);
        }
        key_event(key, 0);
        key_event(key, KEYEVENTF_KEYUP);
        if control {
            key_event(VK_CONTROL, KEYEVENTF_KEYUP);
        }
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
    }
}

#[cfg(not(windows))]
fn send_editing_key(_app: &AppHandle, _id: &str) {}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    version: String,
    url: String,
}

const RELEASE_REPOSITORY: &str = "wan-hua/eaicoding";

fn valid_semver_tag(tag: &str) -> bool {
    let version = tag.strip_prefix('v').unwrap_or(tag);
    if version.is_empty() || version.len() > 128 {
        return false;
    }
    let (without_build, build) = match version.split_once('+') {
        Some((version, build)) if !build.is_empty() && !build.contains('+') => {
            (version, Some(build))
        }
        Some(_) => return false,
        None => (version, None),
    };
    let (core, prerelease) = match without_build.split_once('-') {
        Some((core, prerelease)) if !prerelease.is_empty() => (core, Some(prerelease)),
        Some(_) => return false,
        None => (without_build, None),
    };
    let numbers = core.split('.').collect::<Vec<_>>();
    if numbers.len() != 3
        || numbers.iter().any(|part| {
            part.is_empty()
                || !part.bytes().all(|byte| byte.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
        })
    {
        return false;
    }
    let valid_identifiers = |value: &str, prerelease: bool| {
        value.split('.').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && (!prerelease
                    || !part.bytes().all(|byte| byte.is_ascii_digit())
                    || part.len() == 1
                    || !part.starts_with('0'))
        })
    };
    prerelease.is_none_or(|value| valid_identifiers(value, true))
        && build.is_none_or(|value| valid_identifiers(value, false))
}

#[tauri::command]
pub async fn check_application_update() -> Result<ReleaseInfo, String> {
    let value: serde_json::Value = reqwest::Client::new()
        .get(format!(
            "https://api.github.com/repos/{RELEASE_REPOSITORY}/releases/latest"
        ))
        .header("user-agent", "EAiCoding")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "无法连接更新服务，请稍后重试。")?
        .error_for_status()
        .map_err(|_| "暂时无法获取已发布版本，请稍后重试。")?
        .json()
        .await
        .map_err(|_| "更新服务返回格式无效。")?;
    let version = value["tag_name"]
        .as_str()
        .filter(|v| valid_semver_tag(v))
        .ok_or("更新服务缺少有效版本号。")?
        .to_owned();
    let url = format!(
        "https://github.com/{RELEASE_REPOSITORY}/releases/tag/{}",
        version
    );
    Ok(ReleaseInfo { version, url })
}

#[tauri::command]
pub async fn application_build_info(app: AppHandle) -> Result<serde_json::Value, String> {
    let path = app
        .path()
        .resolve("build-info.json", tauri::path::BaseDirectory::Resource)
        .map_err(|error| error.to_string())?;
    let content = tokio::fs::read_to_string(path)
        .await
        .map_err(|_| "此构建没有附带源码身份清单。".to_string())?;
    serde_json::from_str(&content).map_err(|_| "源码身份清单无效。".into())
}

#[cfg(test)]
mod release_tests {
    use super::{valid_semver_tag, RELEASE_REPOSITORY};

    #[test]
    fn release_tags_are_semver_and_use_the_origin_repository() {
        for valid in ["v0.3.2", "0.3.2", "v1.0.0-beta.2", "v2.4.6+build.17"] {
            assert!(valid_semver_tag(valid), "{valid}");
        }
        for invalid in [
            "",
            "latest",
            "v0.3",
            "v01.2.3",
            "v1.2.3-01",
            "v1.2.3/../../evil",
        ] {
            assert!(!valid_semver_tag(invalid), "{invalid}");
        }
        assert_eq!(RELEASE_REPOSITORY, "wan-hua/eaicoding");
    }
}
