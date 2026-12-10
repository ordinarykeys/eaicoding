//! Native e2txt window projects. Geometry lives in .form.json; properties and
//! event handlers are emitted as Easy Language source so they remain editable.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, fs, path::Path};

fn default_backend() -> String {
    "native".to_string()
}

#[derive(Debug, Deserialize, Serialize)]
pub struct GuiProject {
    #[serde(default = "default_backend")]
    pub backend: String,
    pub windows: Vec<GuiWindow>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct GuiWindow {
    pub name: String,
    pub title: String,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub declarations: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub events: Vec<GuiEvent>,
    #[serde(default)]
    pub controls: Vec<GuiControl>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct GuiControl {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub events: Vec<GuiEvent>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct GuiEvent {
    pub name: String,
    pub code: String,
}

fn identifier(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 64
        && name
            .chars()
            .enumerate()
            .all(|(i, c)| c == '_' || c.is_alphabetic() || (i > 0 && c.is_ascii_digit()))
}

fn validate_events(events: &[GuiEvent], supported: &[&str]) -> Result<(), String> {
    let mut names = HashSet::new();
    for event in events {
        if !supported.contains(&event.name.as_str()) || !names.insert(&event.name) {
            return Err(format!(
                "事件不支持或重复：{}；可用事件：{}",
                event.name,
                supported.join("、")
            ));
        }
        if event
            .code
            .lines()
            .any(|line| line.trim_start().starts_with(".子程序"))
        {
            return Err("events.code 只能包含事件体；其他子程序请放在窗口 code 字段".into());
        }
    }
    Ok(())
}

impl GuiProject {
    pub fn validate(&self) -> Result<(), String> {
        if self.backend == "exui" && self.windows.len() > 1 {
            return Err("EXUI backend 当前仅支持启动窗口；附加窗口请使用 native backend".into());
        }
        if self.backend != "native" && self.backend != "exui" {
            return Err(format!("不支持的 GUI backend：{}；可用 native 或 exui", self.backend));
        }
        if self.windows.is_empty() || self.windows.len() > 8 || self.windows[0].name != "_启动窗口"
        {
            return Err("需要 1–8 个窗口，第一个窗口必须命名为 _启动窗口".into());
        }
        let mut names = HashSet::new();
        // Window and control names share the native project's identifier space.
        for window in &self.windows {
            if !identifier(&window.name) || !names.insert(window.name.clone()) {
                return Err(format!("窗口名无效或重复：{}", window.name));
            }
        }
        if self.backend == "exui" && !names.insert(format!("{}_EXUI", self.windows[0].name)) {
            return Err("EXUI 生成的内部窗口名与用户控件重名".into());
        }
        for window in &self.windows {
            if !(160..=4096).contains(&window.width)
                || !(100..=4096).contains(&window.height)
                || window.controls.len() > 200
            {
                return Err(format!(
                    "窗口 {} 尺寸超出范围或控件超过 200 个",
                    window.name
                ));
            }
            validate_events(&window.events, &["创建完毕", "将被销毁"])?;
            if window
                .declarations
                .lines()
                .any(|l| l.trim_start().starts_with(".子程序"))
            {
                return Err("declarations 只能放程序集变量声明，子程序请放在 code 字段".into());
            }
            for control in &window.controls {
                if !identifier(&control.name) || !names.insert(control.name.clone()) {
                    return Err(format!("控件名无效或重复：{}", control.name));
                }
                if control.width == 0
                    || control.height == 0
                    || control.left.saturating_add(control.width) > window.width
                    || control.top.saturating_add(control.height) > window.height
                {
                    return Err(format!("控件 {} 超出窗口范围或尺寸为零", control.name));
                }
                let supported: &[&str] = if self.backend == "exui" {
                    match control.kind.as_str() {
                        "按钮" | "按钮EX" | "选择框" | "选择框EX" | "单选框" | "单选框EX" | "标签" | "标签EX" => &["被单击"],
                        "编辑框" | "编辑框EX" => &["内容被改变"],
                        _ => return Err(format!("EXUI backend 暂不支持控件类型：{}；可用按钮/编辑框/标签/选择框/单选框", control.kind)),
                    }
                } else {
                    match control.kind.as_str() {
                        "按钮" | "选择框" | "单选框" => &["被单击"],
                        "编辑框" => &["内容被改变"],
                        "标签" => &["被单击"],
                        _ => return Err(format!("暂不支持控件类型：{}；支持按钮、编辑框、标签、选择框、单选框", control.kind)),
                    }
                };
                validate_events(&control.events, supported)?;
            }
        }
        if serde_json::to_vec(self).map_err(|e| e.to_string())?.len() > 2_000_000 {
            return Err("窗口工程描述超过 2MB".into());
        }
        Ok(())
    }
}

fn exui_control_kind(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "按钮" | "按钮EX" => "按钮EX",
        "编辑框" | "编辑框EX" => "编辑框EX",
        "标签" | "标签EX" => "标签EX",
        "选择框" | "选择框EX" => "选择框EX",
        "单选框" | "单选框EX" => "单选框EX",
        _ => return None,
    })
}

fn event_name_for_backend<'a>(backend: &str, event: &'a str) -> &'a str {
    if backend == "exui" && event == "被单击" { "鼠标左键单击" } else { event }
}

fn exui_text_property(kind: &str, is_window: bool) -> Option<&'static str> {
    if is_window {
        return Some("标题");
    }
    Some(match kind {
        "按钮" | "按钮EX" | "标签" | "标签EX" | "选择框" | "选择框EX" | "单选框" | "单选框EX" => "标题",
        "编辑框" | "编辑框EX" => "内容",
        _ => return None,
    })
}

fn native_control(name: &str, kind: &str, left: u32, top: u32, width: u32, height: u32) -> Value {
    native_control_with_extension(name, kind, left, top, width, height, "")
}

fn native_control_with_extension(name: &str, kind: &str, left: u32, top: u32, width: u32, height: u32, extension: &str) -> Value {
    json!({"Children":[],"Comment":"","Cursor":"00000000","DataType":kind,
        "Disable":false,"ExtensionData":extension,"Height":height,"Left":left,"Name":name,
        "Tag":"","Top":top,"UnknownBeforeEvents":0,
        "UnknownBeforeExtensionData":"0000000000000000000000000000000000000000",
        "UnknownBeforeLeft":0,"UnknownBeforeName":"0000000000000000000000000000000000000000",
        "UnknownBeforeParent":0,"UnknownBeforeVisible":0,"Visible":true,"Width":width})
}

// Byte literals preserve the native GBK text encoding and cannot inject code.
fn text_expression(text: &str) -> Result<String, String> {
    if text.is_empty() {
        return Ok("“”".into());
    }
    let (bytes, _, invalid) = encoding_rs::GBK.encode(text);
    if invalid {
        return Err("控件文本含易语言 GBK 不支持的字符".into());
    }
    Ok(format!(
        "到文本 ({{{}}})",
        bytes
            .iter()
            .map(|b| b.to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

fn event_source(owner: &str, event: &GuiEvent, backend: &str) -> String {
    let mut source = format!("\r\n.子程序 _{}_{}", owner, event_name_for_backend(backend, &event.name));
    if backend == "exui" {
        match event.name.as_str() {
            "被单击" => source.push_str(", 整数型\r\n.参数 坐标x, 整数型\r\n.参数 坐标y, 整数型\r\n.参数 保留参数1, 整数型\r\n.参数 保留参数2, 整数型"),
            "内容被改变" => source.push_str(", 整数型\r\n.参数 改变模式, 整数型\r\n.参数 保留参数1, 整数型\r\n.参数 保留参数2, 整数型\r\n.参数 保留参数3, 整数型"),
            _ => {}
        }
    }
    source.push_str("\r\n");
    source.push_str(&event.code.replace("\r\n", "\n").replace('\n', "\r\n"));
    if backend == "exui" && !event.code.lines().any(|line| line.trim_start().starts_with("返回")) {
        source.push_str("\r\n返回 (0)");
    }
    source.push_str("\r\n");
    source
}

/// The caller supplies an isolated copy of the bundled console template.
pub fn write_gui_project(root: &Path, project: &GuiProject) -> Result<String, String> {
    project.validate()?;
    let write = |path: &Path, text: &str| {
        fs::write(path, text).map_err(|e| format!("写入 {} 失败：{}", path.display(), e))
    };
    fs::create_dir_all(root.join("窗口")).map_err(|e| e.to_string())?;
    write(&root.join("配置/系统.config.json"), &serde_json::to_string_pretty(&json!({
        "Lang":1,"ProjectType":0,"ProjectVersion":{"Major":1,"Minor":7},"Type":1,"Version":{"Major":5,"Minor":6}
    })).unwrap())?;
    if project.backend == "exui" {
        // This identity is taken from the bundled ExuiKrnln.fne GetNewInf result.
        write(&root.join("配置/支持库.config.json"), &serde_json::to_string_pretty(&json!([
            {"CmdCount":579,"Guid":"d09f2340818511d396f6aaf844c7e325","Key":"krnln","MaxRefConstPos":0,"MaxRefObjectPos":0,"Name":"系统核心支持库","Version":{"Major":5,"Minor":7}},
            {"CmdCount":1024,"Guid":"5014D8FA6DCA40b68FA626D8186666EB","Key":"ExuiKrnln","MaxRefConstPos":0,"MaxRefObjectPos":0,"Name":"EXUI++界面库20240921","Version":{"Major":2024,"Minor":9}}
        ])).unwrap())?;
    }
    write(&root.join("代码/程序集1.static.e.txt"), ".版本 2\r\n.程序集 程序集1\r\n.子程序 _启动子程序, 整数型\r\n载入 (_启动窗口, , 真)\r\n返回 (0)\r\n")?;
    let mut order = String::new();
    for (index, window) in project.windows.iter().enumerate() {
        let assembly = format!("窗口程序集_{}", window.name);
        order.push_str(&format!("{}\r\n", assembly));
        let controls = if project.backend == "exui" {
            let exui_window = native_control(&format!("{}_EXUI", window.name), "窗口EX", 0, 0, window.width, window.height);
            let host = native_control_with_extension("", "窗口", 100, 100, window.width, window.height,
                "040000000200000001000000000000FF00000000000000000100000001000000010000000000000000000000010000000000000000000000010000000000000000000000000000000000000000000000000000000C000000B3ACBCB6B0B4C5A5D1DDCABE00000000");
            // e2txt indexes form controls from the flat Controls array.
            let mut controls = vec![host, exui_window];
            controls.extend(window.controls.iter().map(|c| native_control(&c.name, exui_control_kind(&c.kind).unwrap(), c.left, c.top, c.width, c.height)));
            controls
        } else {
            let mut controls = vec![native_control("", "窗口", 100, 100, window.width, window.height)];
            controls.extend(window.controls.iter().map(|c| native_control(&c.name, &c.kind, c.left, c.top, c.width, c.height)));
            controls
        };
        let form = json!({"Class":assembly,"Comment":"","Controls":controls,
            "Id":1375797249u32 + index as u32,"Menus":[],"Name":window.name,"UnknownAfterId":0,"UnknownBeforeClass":0});
        write(
            &root.join(format!("窗口/{}.form.json", window.name)),
            &serde_json::to_string_pretty(&form).unwrap(),
        )?;
        let mut code = format!(
            ".版本 2\r\n.程序集 {}\r\n{}\r\n\r\n.子程序 _{}_创建完毕\r\n",
            assembly,
            window.declarations,
            window.name
        );
        if !window.title.is_empty() {
            if project.backend == "exui" {
                code.push_str(&format!("{}.标题 ＝ {}\r\n", window.name, text_expression(&window.title)?));
            }
            let (target, property) = if project.backend == "exui" {
                (format!("{}_EXUI", window.name), exui_text_property("窗口EX", true).unwrap())
            } else {
                (window.name.clone(), "标题")
            };
            code.push_str(&format!("{}.{} ＝ {}\r\n", target, property, text_expression(&window.title)?));
        }
        for control in &window.controls {
            if control.text.is_empty() {
                continue;
            }
            let property = if project.backend == "exui" {
                exui_text_property(&control.kind, false).ok_or_else(|| format!("EXUI 控件 {} 不支持文字属性，拒绝生成", control.kind))?
            } else if control.kind == "编辑框" {
                "内容"
            } else {
                "标题"
            };
            code.push_str(&format!(
                "{}.{} ＝ {}\r\n",
                control.name,
                property,
                text_expression(&control.text)?
            ));
        }
        if let Some(event) = window.events.iter().find(|e| e.name == "创建完毕") {
            code.push_str(&event.code);
            code.push_str("\r\n");
        }
        for event in window.events.iter().filter(|e| e.name != "创建完毕") {
            code.push_str(&event_source(&window.name, event, &project.backend));
        }
        for control in &window.controls {
            for event in &control.events {
                code.push_str(&event_source(&control.name, event, &project.backend));
            }
        }
        code.push_str("\r\n");
        code.push_str(&window.code);
        write(&root.join(format!("代码/{}.form.e.txt", assembly)), &code)?;
    }
    write(&root.join("代码/排序.list.txt"), &order)?;
    let layout = root.join("gui-layout.json");
    write(
        &layout,
        &serde_json::to_string_pretty(project).map_err(|e| e.to_string())?,
    )?;
    Ok(layout.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    pub fn demo() -> GuiProject {
        serde_json::from_value(json!({"backend":"native","windows":[{"name":"_启动窗口","title":"EAiCoding GUI Probe","width":500,"height":320,
            "controls":[{"name":"按钮1","type":"按钮","left":30,"top":100,"width":120,"height":32,"text":"Click",
                "events":[{"name":"被单击","code":"编辑框1.内容 ＝ “Clicked”"}]},
                {"name":"编辑框1","type":"编辑框","left":30,"top":40,"width":280,"height":28,"text":"Ready"}]}]})).unwrap()
    }
    #[test]
    fn rejects_invalid_layouts() {
        let mut project = demo();
        project.windows[0].controls[0].name = "../escape".into();
        assert!(project.validate().is_err());
        project.windows[0].controls[0].name = "编辑框1".into();
        assert!(project.validate().is_err());
        project.windows[0].controls[0].name = "按钮1".into();
        project.windows[0].controls[0].left = 500;
        assert!(project.validate().is_err());
    }
    #[test]
    fn emits_native_layout_and_bound_event_source() {
        let root = std::env::temp_dir().join(format!("eaicoding-gui-{}", std::process::id()));
        fs::create_dir_all(root.join("代码")).unwrap();
        fs::create_dir_all(root.join("配置")).unwrap();
        fs::write(root.join("代码/程序集1.static.e.txt"), ".版本 2\r\n").unwrap();
        write_gui_project(&root, &demo()).unwrap();
        let code = fs::read_to_string(root.join("代码/窗口程序集__启动窗口.form.e.txt")).unwrap();
        assert!(code.contains(".子程序 __启动窗口_创建完毕"));
        assert!(code.contains(".子程序 _按钮1_被单击"));
        assert!(code.contains("编辑框1.内容 ＝ “Clicked”"));
        let form: Value =
            serde_json::from_slice(&fs::read(root.join("窗口/_启动窗口.form.json")).unwrap())
                .unwrap();
        assert_eq!(form["Controls"][1]["Left"], 30);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn exui_backend_generates_native_host_exui_controls_and_events() {
        let mut project = demo();
        project.backend = "exui".into();
        project.windows[0].controls[0].kind = "按钮".into();
        project.windows[0].controls[0].events[0].code = "编辑框1.内容 ＝ 到文本 ({67,108,105,99,107,101,100})".into();
        let root = std::env::temp_dir().join(format!("eaicoding-exui-{}", std::process::id()));
        fs::create_dir_all(root.join("代码")).unwrap();
        fs::create_dir_all(root.join("配置")).unwrap();
        fs::write(root.join("代码/程序集1.static.e.txt"), ".版本 2\r\n").unwrap();
        write_gui_project(&root, &project).unwrap();
        let code = fs::read_to_string(root.join("代码/窗口程序集__启动窗口.form.e.txt")).unwrap();
        assert!(code.contains("_启动窗口_EXUI.标题"));
        assert!(code.contains("按钮1.标题"));
        assert!(code.contains("编辑框1.内容"));
        assert!(code.contains(".子程序 _按钮1_鼠标左键单击, 整数型"));
        assert!(code.contains(".参数 坐标x, 整数型"));
        assert!(code.contains(".参数 保留参数2, 整数型"));
        assert!(code.contains("返回 (0)"));
        let entry = fs::read_to_string(root.join("代码/程序集1.static.e.txt")).unwrap();
        assert!(entry.contains("载入 (_启动窗口, , 真)"));
        let form: Value = serde_json::from_slice(&fs::read(root.join("窗口/_启动窗口.form.json")).unwrap()).unwrap();
        assert_eq!(form["Controls"][0]["DataType"], "窗口");
        assert_eq!(form["Controls"][0]["ExtensionData"], "040000000200000001000000000000FF00000000000000000100000001000000010000000000000000000000010000000000000000000000010000000000000000000000000000000000000000000000000000000C000000B3ACBCB6B0B4C5A5D1DDCABE00000000");
        assert_eq!(form["Controls"][1]["DataType"], "窗口EX");
        assert_eq!(form["Controls"][2]["DataType"], "按钮EX");
        assert_eq!(form["Controls"][3]["DataType"], "编辑框EX");
        let libs: Value = serde_json::from_slice(&fs::read(root.join("配置/支持库.config.json")).unwrap()).unwrap();
        assert_eq!(libs[1]["Guid"], "5014D8FA6DCA40b68FA626D8186666EB");
        fs::remove_dir_all(root).unwrap();
        let mut unsupported = project;
        unsupported.windows[0].controls[0].kind = "进度条EX".into();
        assert!(unsupported.validate().is_err());
    }

    #[test]
    #[ignore = "EXUI toolchain smoke fixture; run through scripts/test-exui-native.ps1"]
    fn exui_gui_fixture() {
        let root = std::path::PathBuf::from(std::env::var("EAICODING_EXUI_SMOKE_DIR").expect("EXUI smoke directory required"));
        assert!(!root.exists(), "smoke output must be a new directory");
        crate::ecode_parser::copy_dir_all(&Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/templates/console.ecode"), &root).unwrap();
        let mut project = demo();
        project.backend = "exui".into();
        project.windows[0].title = "EXUI 2024.9.21".into();
        project.windows[0].events.push(GuiEvent {
            name: "创建完毕".into(),
            code: "_启动窗口.标题 ＝ 到文本 ({69,65,105,67,111,100,105,110,103,32,69,88,85,73,32,80,114,111,98,101})".into(),
        });
        if let Ok(marker) = std::env::var("EAICODING_EXUI_SMOKE_MARKER") {
            let literal = marker.as_bytes().iter().map(u8::to_string).collect::<Vec<_>>().join(",");
            project.windows[0].events.last_mut().unwrap().code.push_str(&format!("\r\n写到文件 (到文本 ({{{literal}}}), 到字节集 (到文本 ({{79,75}})))\r\n结束 ()"));
        }
        project.windows[0].controls[0].kind = "按钮EX".into();
        project.windows[0].controls.extend(serde_json::from_value::<Vec<GuiControl>>(json!([
            {"name":"标签1","type":"标签EX","left":20,"top":120,"width":160,"height":24,"text":"Label"},
            {"name":"选择框1","type":"选择框EX","left":20,"top":150,"width":120,"height":24,"text":"Check"},
            {"name":"单选框1","type":"单选框EX","left":160,"top":150,"width":120,"height":24,"text":"Radio"}
        ])).unwrap());
        project.windows[0].controls[0].name = "按钮EX1".into();
        project.windows[0].controls[1].name = "编辑框1".into();
        project.windows[0].controls[0].events[0].code = "编辑框1.内容 ＝ 到文本 ({67,108,105,99,107,101,100})\r\n_启动窗口.标题 ＝ 到文本 ({69,88,85,73,32,67,108,105,99,107,101,100})".into();
        write_gui_project(&root, &project).unwrap();
        let e_root = std::path::PathBuf::from(std::env::var("EAICODING_EXUI_SMOKE_E_ROOT").expect("EXUI runtime required"));
        crate::eagent_tools::prepare_exui_runtime(&Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/eroot/e.zip"), &e_root).unwrap();
        let binding = tauri::async_runtime::block_on(crate::support_library::prepare_exui_binding(&root, &e_root)).unwrap();
        let bound = crate::e2txt_environment::prepare(&Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/e2txt/e2txt.exe"), &root.join("converter")).unwrap();
        fs::write(root.join("converter-path.txt"), bound.to_string_lossy().as_bytes()).unwrap();
        fs::write(root.join("exui-binding.json"), serde_json::to_vec_pretty(&binding).unwrap()).unwrap();
    }

    #[test]
    #[ignore = "native toolchain smoke fixture; run through scripts/test-native-gui.ps1"]
    fn native_gui_fixture() {
        let root = std::path::PathBuf::from(
            std::env::var("EAICODING_GUI_SMOKE_DIR").expect("smoke directory required"),
        );
        assert!(!root.exists(), "smoke output must be a new directory");
        crate::ecode_parser::copy_dir_all(
            &Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("resources/eagent-tools/templates/console.ecode"),
            &root,
        )
        .unwrap();
        let mut project = demo();
        project.windows[0].title = "EAiCoding 窗口测试".into();
        project.windows[0].controls.extend(serde_json::from_value::<Vec<GuiControl>>(json!([
            {"name":"标签1","type":"标签","left":30,"top":10,"width":280,"height":24,"text":"Label"},
            {"name":"选择框1","type":"选择框","left":30,"top":160,"width":150,"height":28,"text":"Checkbox"},
            {"name":"单选框1","type":"单选框","left":200,"top":160,"width":150,"height":28,"text":"Radio"}
        ])).unwrap());
        write_gui_project(&root, &project).unwrap();
    }
}
