use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, WebviewWindow};

const MAX_HTML_BYTES: usize = 1024 * 1024;
const MAX_CONTEXT_BYTES: usize = 512 * 1024;
const MAX_TOOL_ARGUMENT_BYTES: usize = 64 * 1024;
const MAX_RESOURCES: usize = 8;
const MAX_TOOLS: usize = 100;
const WRAPPER_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; form-action 'none'";
const VIEW_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; sandbox allow-scripts";
const RESOURCE_CSP: &str = "default-src 'none';";

static RESOURCES: LazyLock<Mutex<HashMap<String, McpAppResource>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
struct McpAppResource {
    html: String,
    scope_id: String,
    server_id: String,
    allowed_tools: Vec<String>,
    tool_input: Value,
    tool_result: Value,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && matches!(id.as_bytes()[14], b'1'..=b'8')
        && matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'A' | b'b' | b'B')
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn valid_scope_id(scope_id: &str) -> bool {
    !scope_id.is_empty()
        && scope_id.len() <= 128
        && scope_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn window_label(id: &str) -> String {
    format!("mcp-app-{id}")
}

fn window_id(label: &str) -> Option<&str> {
    let id = label.strip_prefix("mcp-app-")?;
    valid_id(id).then_some(id)
}

fn verify_child_window(label: &str, id: &str) -> Result<(), String> {
    if !valid_id(id) || label != window_label(id) {
        return Err("MCP App Webview 与资源 ID 不匹配".into());
    }
    Ok(())
}

fn validate_html(html: &str) -> Result<(), String> {
    if html.trim().is_empty() {
        return Err("MCP App HTML 不能为空".into());
    }
    if html.len() > MAX_HTML_BYTES {
        return Err("MCP App HTML 超过 1 MiB".into());
    }
    if html.contains('\0') {
        return Err("MCP App HTML 不能包含 NUL 字符".into());
    }
    Ok(())
}

fn validate_context(tool_input: &Value, tool_result: &Value) -> Result<(), String> {
    let input_size = serde_json::to_vec(tool_input)
        .map_err(|error| error.to_string())?
        .len();
    let result_size = serde_json::to_vec(tool_result)
        .map_err(|error| error.to_string())?
        .len();
    if input_size.saturating_add(result_size) > MAX_CONTEXT_BYTES {
        return Err("MCP App 初始工具数据超过 512 KiB".into());
    }
    if !tool_result.get("content").is_some_and(Value::is_array) {
        return Err("MCP App 工具结果格式无效".into());
    }
    Ok(())
}

pub fn validate_resource_meta(meta: &Value) -> Result<(), String> {
    if let Some(domain) = meta.get("domain") {
        if !domain.as_str().is_some_and(str::is_empty) {
            return Err("MCP App 试点不允许独立 UI 域名".into());
        }
    }

    if let Some(permissions) = meta.get("permissions") {
        let permissions = permissions
            .as_object()
            .ok_or_else(|| "MCP App 权限元数据格式无效".to_string())?;
        if !permissions.is_empty() {
            return Err("MCP App 试点不授予摄像头、麦克风、定位或剪贴板权限".into());
        }
    }

    if let Some(csp) = meta.get("csp") {
        let csp = csp
            .as_object()
            .ok_or_else(|| "MCP App CSP 元数据格式无效".to_string())?;
        for (key, value) in csp {
            if !matches!(
                key.as_str(),
                "connectDomains" | "resourceDomains" | "frameDomains" | "baseUriDomains"
            ) {
                return Err(format!("MCP App CSP 字段暂不支持：{key}"));
            }
            let domains = value
                .as_array()
                .ok_or_else(|| format!("MCP App CSP 字段格式无效：{key}"))?;
            if !domains.is_empty() {
                return Err("MCP App 试点不允许外部网络、资源或嵌套页面".into());
            }
        }
    }

    Ok(())
}

fn validate_allowed_tools(requested: &[String], server: &Value) -> Result<(), String> {
    if requested.len() > MAX_TOOLS {
        return Err("MCP App 工具数超过限制".into());
    }
    let has_explicit_allow_list = server["allowedTools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty());
    let configured_allowed: HashSet<&str> = server["allowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let configured_read_only: HashSet<&str> = server["readOnlyTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut unique = HashSet::new();
    for name in requested {
        if name.is_empty()
            || name.len() > 256
            || name.chars().any(char::is_control)
            || !unique.insert(name.as_str())
        {
            return Err("MCP App 工具列表无效".into());
        }
        if !configured_read_only.contains(name.as_str())
            || (has_explicit_allow_list && !configured_allowed.contains(name.as_str()))
        {
            return Err(format!("MCP App 只能使用已授权的只读工具：{name}"));
        }
    }
    Ok(())
}

fn app_visible_to_server_tool(tool: &Value) -> bool {
    let visibility = tool["_meta"]["ui"]["visibility"].as_array();
    !visibility.is_some_and(|items| items.len() == 1 && items[0] == "model")
}

fn validate_tool_call(
    resource: &McpAppResource,
    name: &str,
    arguments: &Value,
) -> Result<(), String> {
    if !resource.allowed_tools.iter().any(|tool| tool == name) {
        return Err("MCP App 调用的工具不在只读授权列表中".into());
    }
    if !arguments.is_object() {
        return Err("MCP App 工具参数必须是对象".into());
    }
    if serde_json::to_vec(arguments)
        .map_err(|error| error.to_string())?
        .len()
        > MAX_TOOL_ARGUMENT_BYTES
    {
        return Err("MCP App 工具参数超过 64 KiB".into());
    }
    Ok(())
}

async fn read_only_app_tools(
    app: &AppHandle,
    server_id: &str,
    scope_id: &str,
    requested: &[String],
) -> Result<Vec<Value>, String> {
    let config = crate::agent_runtime::settings(app).await?;
    let server = config["mcpServers"]
        .as_array()
        .and_then(|servers| servers.iter().find(|server| server["id"] == server_id))
        .filter(|server| server["enabled"] == true)
        .ok_or("MCP 服务器未启用或已移除")?;
    validate_allowed_tools(requested, server)?;

    let listing = crate::agent_runtime::agent_runtime_request(
        app.clone(),
        json!({"operation":"mcp.tools", "scopeId":scope_id, "serverId":server_id}),
        None,
    )
    .await?;
    let tools = listing["tools"]
        .as_array()
        .ok_or("MCP 服务器没有返回工具列表")?;
    let mut selected = Vec::with_capacity(requested.len());
    for name in requested {
        let source = tools
            .iter()
            .find(|tool| tool["name"].as_str() == Some(name.as_str()) && tool["readOnly"] == true)
            .filter(|tool| app_visible_to_server_tool(tool))
            .ok_or_else(|| format!("MCP App 工具已移除、不可见或不是只读工具：{name}"))?;
        let mut tool = source.clone();
        if let Some(fields) = tool.as_object_mut() {
            fields.remove("readOnly");
        }
        selected.push(tool);
    }
    Ok(selected)
}

#[tauri::command]
pub async fn mcp_app_register(
    app: AppHandle,
    id: String,
    html: String,
    resource_meta: Value,
    scope_id: String,
    server_id: String,
    allowed_tools: Vec<String>,
    tool_input: Value,
    tool_result: Value,
) -> Result<String, String> {
    if !valid_id(&id) {
        return Err("MCP App 资源 ID 无效".into());
    }
    if !valid_scope_id(&scope_id) || server_id.is_empty() || server_id.len() > 128 {
        return Err("MCP App 权限作用域或服务器 ID 无效".into());
    }
    validate_html(&html)?;
    validate_context(&tool_input, &tool_result)?;
    validate_resource_meta(&resource_meta)?;
    let _validated_tools = read_only_app_tools(&app, &server_id, &scope_id, &allowed_tools).await?;

    let mut resources = RESOURCES
        .lock()
        .map_err(|_| "MCP App 资源表无法锁定".to_string())?;
    if resources.contains_key(&id) {
        return Err("MCP App 资源 ID 已存在".into());
    }
    if resources.len() >= MAX_RESOURCES {
        return Err("MCP App 同时打开的资源数已达上限".into());
    }
    resources.insert(
        id.clone(),
        McpAppResource {
            html,
            scope_id,
            server_id,
            allowed_tools,
            tool_input,
            tool_result,
        },
    );

    #[cfg(target_os = "windows")]
    let url = format!("http://mcp-app.localhost/{id}");
    #[cfg(not(target_os = "windows"))]
    let url = format!("mcp-app://localhost/{id}");
    Ok(url)
}

fn registered_app(label: &str, id: &str) -> Result<McpAppResource, String> {
    verify_child_window(label, id)?;
    RESOURCES
        .lock()
        .map_err(|_| "MCP App 资源表无法锁定".to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "MCP App 资源已关闭或过期".into())
}

#[tauri::command]
pub async fn mcp_app_init(
    app: AppHandle,
    webview: WebviewWindow,
    id: String,
) -> Result<Value, String> {
    let resource = registered_app(webview.label(), &id)?;
    let current_tools = read_only_app_tools(
        &app,
        &resource.server_id,
        &resource.scope_id,
        &resource.allowed_tools,
    )
    .await?;
    Ok(json!({
        "toolInput": resource.tool_input,
        "toolResult": resource.tool_result,
        "tools": current_tools,
    }))
}

#[tauri::command]
pub async fn mcp_app_call(
    app: AppHandle,
    webview: WebviewWindow,
    id: String,
    name: String,
    args: Value,
) -> Result<Value, String> {
    let resource = registered_app(webview.label(), &id)?;
    validate_tool_call(&resource, &name, &args)?;
    let _current_tools = read_only_app_tools(
        &app,
        &resource.server_id,
        &resource.scope_id,
        &resource.allowed_tools,
    )
    .await?;
    crate::agent_runtime::agent_runtime_request(
        app,
        json!({
            "operation": "mcp.call",
            "scopeId": resource.scope_id,
            "serverId": resource.server_id,
            "name": name,
            "arguments": args,
        }),
        None,
    )
    .await
}

pub fn close_window(app: &AppHandle, label: &str) -> Result<(), String> {
    if window_id(label).is_none() {
        return Err("MCP App 窗口标记无效".into());
    }
    if let Some(window) = app.get_webview_window(label) {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn remove_resource(id: &str) -> Result<Option<McpAppResource>, String> {
    RESOURCES
        .lock()
        .map_err(|_| "MCP App 资源表无法锁定".to_string())
        .map(|mut resources| resources.remove(id))
}

fn close_scope_later(app: AppHandle, scope_id: String) {
    tauri::async_runtime::spawn(async move {
        let _ = crate::agent_runtime::agent_runtime_request(
            app,
            json!({ "operation": "scope.close", "scopeId": scope_id }),
            None,
        )
        .await;
    });
}

pub fn release_window(app: &AppHandle, label: &str) {
    let Some(id) = window_id(label) else {
        return;
    };
    if let Ok(Some(resource)) = remove_resource(id) {
        close_scope_later(app.clone(), resource.scope_id);
    }
}

#[tauri::command]
pub async fn mcp_app_release(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("MCP App 资源 ID 无效".into());
    }
    if let Some(resource) = remove_resource(&id)? {
        let _ = crate::agent_runtime::agent_runtime_request(
            app.clone(),
            json!({ "operation": "scope.close", "scopeId": resource.scope_id }),
            None,
        )
        .await;
    }
    close_window(&app, &window_label(&id))
}

fn response(
    status: StatusCode,
    content_type: &'static str,
    csp: &'static str,
    body: Vec<u8>,
) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(body)
        .expect("static MCP App response headers are valid")
}

fn wrapper_html(id: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>MCP App</title><style>html,body,iframe{{width:100%;height:100%;margin:0;border:0;overflow:hidden}}body{{background:#fff}}</style></head><body><iframe id=\"mcp-app-view\" title=\"MCP App\" sandbox=\"allow-scripts\" src=\"/{id}/view\"></iframe><script src=\"/{id}/host.js\" defer></script></body></html>"
    )
}

pub fn serve(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() != Method::GET {
        return response(
            StatusCode::METHOD_NOT_ALLOWED,
            "text/plain; charset=utf-8",
            RESOURCE_CSP,
            b"method not allowed".to_vec(),
        );
    }
    if request.uri().query().is_some() {
        return response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            RESOURCE_CSP,
            b"not found".to_vec(),
        );
    }

    let segments: Vec<&str> = request
        .uri()
        .path()
        .trim_start_matches('/')
        .split('/')
        .collect();
    let Some(id) = segments.first().copied().filter(|id| valid_id(id)) else {
        return response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            RESOURCE_CSP,
            b"not found".to_vec(),
        );
    };
    let resource = RESOURCES
        .lock()
        .ok()
        .and_then(|resources| resources.get(id).cloned());
    let Some(resource) = resource else {
        return response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            RESOURCE_CSP,
            b"not found".to_vec(),
        );
    };

    match segments.as_slice() {
        [_] => response(
            StatusCode::OK,
            "text/html; charset=utf-8",
            WRAPPER_CSP,
            wrapper_html(id).into_bytes(),
        ),
        [_, route] if *route == "view" => response(
            StatusCode::OK,
            "text/html; charset=utf-8",
            VIEW_CSP,
            resource.html.into_bytes(),
        ),
        [_, route] if *route == "host.js" => response(
            StatusCode::OK,
            "application/javascript; charset=utf-8",
            RESOURCE_CSP,
            include_str!("mcp_app_host.js").as_bytes().to_vec(),
        ),
        _ => response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            RESOURCE_CSP,
            b"not found".to_vec(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "12ab34cd-56ef-78ab-90cd-12ef34ab56cd";

    fn resource() -> McpAppResource {
        McpAppResource {
            html: "<html><body>diagnostics</body></html>".into(),
            scope_id: "mcp_app_test".into(),
            server_id: "diagnostics".into(),
            allowed_tools: vec!["read_diagnostics".into()],
            tool_input: json!({"arguments":{}}),
            tool_result: json!({"content":[]}),
        }
    }

    #[test]
    fn validates_metadata_and_bounded_payloads() {
        assert!(validate_resource_meta(&json!({})).is_ok());
        assert!(validate_resource_meta(&json!({"csp":{"connectDomains":[]}})).is_ok());
        assert!(
            validate_resource_meta(&json!({"csp":{"connectDomains":["https://api.example"]}}))
                .is_err()
        );
        assert!(validate_resource_meta(&json!({"permissions":{"clipboardWrite":{}}})).is_err());
        assert!(validate_resource_meta(&json!({"domain":"mcp-app.example"})).is_err());
        assert!(validate_html("<html>ok</html>").is_ok());
        assert!(validate_html(" ").is_err());
        assert!(validate_html(&"x".repeat(MAX_HTML_BYTES + 1)).is_err());
        assert!(validate_context(&json!({}), &json!({"content":[]})).is_ok());
        assert!(validate_context(&json!({}), &json!({"content":"x"})).is_err());
        assert!(validate_context(
            &json!({}),
            &json!({"content":["x".repeat(MAX_CONTEXT_BYTES)]})
        )
        .is_err());
    }

    #[test]
    fn validates_child_window_identity_and_tool_allowlist() {
        assert!(valid_id(ID));
        assert!(!valid_id("../12ab34cd-56ef-78ab-90cd-12ef34ab56cd"));
        assert!(!valid_id("12ab34cd-56ef-08ab-70cd-12ef34ab56cd"));
        assert!(valid_scope_id("mcp_app_test-1"));
        assert!(!valid_scope_id("../scope"));
        assert!(verify_child_window("mcp-app-12ab34cd-56ef-78ab-90cd-12ef34ab56cd", ID).is_ok());
        assert!(verify_child_window("main", ID).is_err());
        assert!(verify_child_window("mcp-app-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", ID).is_err());

        let server =
            json!({"allowedTools":["read_diagnostics"],"readOnlyTools":["read_diagnostics"]});
        assert!(validate_allowed_tools(&["read_diagnostics".into()], &server).is_ok());
        let empty_allow_list = json!({"allowedTools":[],"readOnlyTools":["read_diagnostics"]});
        assert!(validate_allowed_tools(&["read_diagnostics".into()], &empty_allow_list).is_ok());
        assert!(validate_allowed_tools(&["write_fix".into()], &empty_allow_list).is_err());
        assert!(validate_allowed_tools(
            &["another_read_only".into()],
            &json!({"allowedTools":["read_diagnostics"],"readOnlyTools":["read_diagnostics","another_read_only"]})
        )
        .is_err());
        assert!(validate_allowed_tools(&["write_fix".into()], &server).is_err());
        assert!(validate_allowed_tools(
            &["read_diagnostics".into(), "read_diagnostics".into()],
            &server
        )
        .is_err());
        assert!(validate_tool_call(&resource(), "read_diagnostics", &json!({})).is_ok());
        assert!(validate_tool_call(&resource(), "write_fix", &json!({})).is_err());
        assert!(
            validate_tool_call(&resource(), "read_diagnostics", &json!("not an object")).is_err()
        );
    }

    #[test]
    fn serves_wrapper_view_and_host_script_with_separate_csp() {
        let mut resources = RESOURCES.lock().unwrap();
        resources.insert(ID.into(), resource());
        drop(resources);

        let wrapper = serve(
            Request::builder()
                .uri(format!("http://mcp-app.localhost/{ID}"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(wrapper.status(), StatusCode::OK);
        assert_eq!(
            wrapper.headers()[header::CONTENT_SECURITY_POLICY],
            WRAPPER_CSP
        );
        assert!(String::from_utf8_lossy(wrapper.body()).contains("sandbox=\"allow-scripts\""));

        let view = serve(
            Request::builder()
                .uri(format!("http://mcp-app.localhost/{ID}/view"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(view.status(), StatusCode::OK);
        assert_eq!(view.headers()[header::CONTENT_SECURITY_POLICY], VIEW_CSP);
        assert!(VIEW_CSP.contains("connect-src 'none'"));
        assert!(VIEW_CSP.contains("sandbox allow-scripts"));
        assert!(!VIEW_CSP.contains("https:"));

        let script = serve(
            Request::builder()
                .uri(format!("http://mcp-app.localhost/{ID}/host.js"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(script.status(), StatusCode::OK);
        assert_eq!(
            script.headers()[header::CONTENT_TYPE],
            "application/javascript; charset=utf-8"
        );
        assert!(String::from_utf8_lossy(script.body()).contains("ui/initialize"));

        let unknown = serve(
            Request::builder()
                .uri("http://mcp-app.localhost/not-registered")
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
        let nested = serve(
            Request::builder()
                .uri(format!("http://mcp-app.localhost/{ID}/other"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(nested.status(), StatusCode::NOT_FOUND);
        RESOURCES.lock().unwrap().remove(ID);
    }
}
