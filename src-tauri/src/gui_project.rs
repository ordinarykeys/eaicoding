//! Native e-packager window projects. Geometry and event bindings live in XML;
//! event handlers are emitted as Easy Language source so they remain editable.
use serde::{Deserialize, Serialize};
use serde_json::json;
#[cfg(test)]
use std::fs;
use std::{collections::HashSet, path::Path};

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
            return Err(format!(
                "不支持的 GUI backend：{}；可用 native 或 exui",
                self.backend
            ));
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
                        "按钮" | "按钮EX" | "选择框" | "选择框EX" | "单选框" | "单选框EX"
                        | "标签" | "标签EX" => &["被单击"],
                        "编辑框" | "编辑框EX" => &["内容被改变"],
                        _ => {
                            return Err(format!(
                            "EXUI backend 暂不支持控件类型：{}；可用按钮/编辑框/标签/选择框/单选框",
                            control.kind
                        ))
                        }
                    }
                } else {
                    match control.kind.as_str() {
                        "按钮" | "选择框" | "单选框" => &["被单击"],
                        "编辑框" => &["内容被改变"],
                        "标签" => &["被单击"],
                        _ => {
                            return Err(format!(
                                "暂不支持控件类型：{}；支持按钮、编辑框、标签、选择框、单选框",
                                control.kind
                            ))
                        }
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
    if backend == "exui" && event == "被单击" {
        "鼠标左键单击"
    } else {
        event
    }
}

fn exui_text_property(kind: &str, is_window: bool) -> Option<&'static str> {
    if is_window {
        return Some("标题");
    }
    Some(match kind {
        "按钮" | "按钮EX" | "标签" | "标签EX" | "选择框" | "选择框EX" | "单选框" | "单选框EX" => {
            "标题"
        }
        "编辑框" | "编辑框EX" => "内容",
        _ => return None,
    })
}

fn xml_attribute(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\r', "&#13;")
        .replace('\n', "&#10;")
}

fn event_binding(tag: &str, owner: &str, event: &str, assembly: &str) -> String {
    format!(
        "    <{tag}.事件 名称=\"{}\" 处理器=\"{}::_{}_{}\" />\r\n",
        xml_attribute(event),
        xml_attribute(assembly),
        xml_attribute(owner),
        xml_attribute(event)
    )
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
    let mut source = format!(
        "\r\n.子程序 _{}_{}",
        owner,
        event_name_for_backend(backend, &event.name)
    );
    if backend == "exui" {
        match event.name.as_str() {
            "被单击" => source.push_str(", 整数型\r\n.参数 坐标x, 整数型\r\n.参数 坐标y, 整数型\r\n.参数 保留参数1, 整数型\r\n.参数 保留参数2, 整数型"),
            "内容被改变" => source.push_str(", 整数型\r\n.参数 改变模式, 整数型\r\n.参数 保留参数1, 整数型\r\n.参数 保留参数2, 整数型\r\n.参数 保留参数3, 整数型"),
            _ => {}
        }
    }
    source.push_str("\r\n");
    source.push_str(&event.code.replace("\r\n", "\n").replace('\n', "\r\n"));
    if backend == "exui"
        && !event
            .code
            .lines()
            .any(|line| line.trim_start().starts_with("返回"))
    {
        source.push_str("\r\n返回 (0)");
    }
    source.push_str("\r\n");
    source
}

/// Generate the editable e-packager bundle directly, including explicit event bindings.
pub fn write_gui_project(root: &Path, project: &GuiProject) -> Result<String, String> {
    project.validate()?;
    crate::epackager::create_project(root, "窗口程序", true)?;
    if project.backend == "exui" {
        let path = root.join("project/.module.json");
        let mut module = crate::epackager::read_json(&path)?;
        module["dependencies"].as_array_mut().ok_or("dependencies 必须是数组")?.push(json!({"kind":"elib","fileName":crate::eagent_tools::EXUI_LIBRARY_KEY,"name":"EXUI++界面库20240921","guid":"5014D8FA6DCA40b68FA626D8186666EB","versionText":"2024.9","path":"","resolvedPath":"","reExport":false}));
        crate::epackager::write_json(&path, &module)?;
    }
    let startup = format!(".版本 2\r\n.程序集 程序集1\r\n.子程序 _启动子程序, 整数型\r\n载入 ({}, , 真)\r\n返回 (0)\r\n", project.windows[0].name);
    crate::epackager::add_source(root, "程序集1", &startup)?;
    for window in &project.windows {
        let assembly = format!("窗口程序集_{}", window.name);
        let mut form = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n<窗口 名称=\"{}\" 左边=\"100\" 顶边=\"100\" 宽度=\"{}\" 高度=\"{}\" 标题=\"{}\">\r\n", xml_attribute(&window.name), window.width, window.height, xml_attribute(&window.title));
        form.push_str(&event_binding("窗口", &window.name, "创建完毕", &assembly));
        for event in window
            .events
            .iter()
            .filter(|event| event.name != "创建完毕")
        {
            form.push_str(&event_binding("窗口", &window.name, &event.name, &assembly));
        }
        if project.backend == "exui" {
            form.push_str(&format!(
                "  <窗口EX 名称=\"{}_EXUI\" 左边=\"0\" 顶边=\"0\" 宽度=\"{}\" 高度=\"{}\" />\r\n",
                xml_attribute(&window.name),
                window.width,
                window.height
            ));
        }
        for control in &window.controls {
            let kind = if project.backend == "exui" {
                exui_control_kind(&control.kind).unwrap()
            } else {
                &control.kind
            };
            form.push_str(&format!(
                "  <{kind} 名称=\"{}\" 左边=\"{}\" 顶边=\"{}\" 宽度=\"{}\" 高度=\"{}\">\r\n",
                xml_attribute(&control.name),
                control.left,
                control.top,
                control.width,
                control.height
            ));
            for event in &control.events {
                form.push_str(&event_binding(
                    kind,
                    &control.name,
                    event_name_for_backend(&project.backend, &event.name),
                    &assembly,
                ));
            }
            form.push_str(&format!("  </{kind}>\r\n"));
        }
        form.push_str("</窗口>\r\n");
        let relative = format!("src/{}.xml", window.name);
        crate::epackager::write_text(&root.join(&relative), &form)?;
        let meta_path = root.join("project/_meta.json");
        let mut meta = crate::epackager::read_json(&meta_path)?;
        meta["formFiles"].as_array_mut().ok_or("formFiles 必须是数组")?.push(json!({"key":format!("form:{}", window.name),"logicalName":window.name,"relativePath":relative}));
        meta["windowBindings"]
            .as_array_mut()
            .ok_or("windowBindings 必须是数组")?
            .push(json!({"className":assembly,"formName":window.name}));
        meta["rootChildKeys"]
            .as_array_mut()
            .ok_or("rootChildKeys 必须是数组")?
            .push(json!(format!("form:{}", window.name)));
        crate::epackager::write_json(&meta_path, &meta)?;
        let mut code = format!(
            ".版本 2\r\n.程序集 {}\r\n{}\r\n\r\n.子程序 _{}_创建完毕\r\n",
            assembly, window.declarations, window.name
        );
        if !window.title.is_empty() {
            if project.backend == "exui" {
                code.push_str(&format!(
                    "{}.标题 ＝ {}\r\n",
                    window.name,
                    text_expression(&window.title)?
                ));
            }
            let (target, property) = if project.backend == "exui" {
                (
                    format!("{}_EXUI", window.name),
                    exui_text_property("窗口EX", true).unwrap(),
                )
            } else {
                (window.name.clone(), "标题")
            };
            code.push_str(&format!(
                "{}.{} ＝ {}\r\n",
                target,
                property,
                text_expression(&window.title)?
            ));
        }
        for control in &window.controls {
            if control.text.is_empty() {
                continue;
            }
            let property = if project.backend == "exui" {
                exui_text_property(&control.kind, false)
                    .ok_or_else(|| format!("EXUI 控件 {} 不支持文字属性，拒绝生成", control.kind))?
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
            code.push_str(&event_source(&window.name, event, "native"));
        }
        for control in &window.controls {
            for event in &control.events {
                code.push_str(&event_source(&control.name, event, &project.backend));
            }
        }
        code.push_str("\r\n");
        code.push_str(&window.code);
        crate::epackager::add_source(root, &assembly, &code)?;
    }
    let layout = root.join("gui-layout.json");
    crate::epackager::write_text(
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
    fn emits_native_xml_with_real_event_bindings() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-gui-{:016x}", rand::random::<u64>()));
        write_gui_project(&root, &demo()).unwrap();
        let code = fs::read_to_string(root.join("src/窗口程序集__启动窗口.txt")).unwrap();
        assert!(code.contains(".子程序 __启动窗口_创建完毕"));
        assert!(code.contains(".子程序 _按钮1_被单击"));
        let xml = fs::read_to_string(root.join("src/_启动窗口.xml")).unwrap();
        assert!(xml.contains("<按钮 名称=\"按钮1\" 左边=\"30\""));
        assert!(xml.contains("处理器=\"窗口程序集__启动窗口::_按钮1_被单击\""));
        let meta = crate::epackager::read_json(&root.join("project/_meta.json")).unwrap();
        assert_eq!(meta["windowBindings"][0]["formName"], "_启动窗口");
        assert_eq!(meta["systemInfo"]["compileType"], 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn exui_generation_binds_native_host_and_control_events() {
        let mut project = demo();
        project.backend = "exui".into();
        let root =
            std::env::temp_dir().join(format!("eaicoding-exui-{:016x}", rand::random::<u64>()));
        write_gui_project(&root, &project).unwrap();
        let code = fs::read_to_string(root.join("src/窗口程序集__启动窗口.txt")).unwrap();
        assert!(code.contains(".子程序 _按钮1_鼠标左键单击, 整数型"));
        assert!(code.contains(".参数 坐标x, 整数型"));
        let xml = fs::read_to_string(root.join("src/_启动窗口.xml")).unwrap();
        assert!(xml.contains("<窗口EX 名称=\"_启动窗口_EXUI\""));
        assert!(xml.contains("<按钮EX.事件 名称=\"鼠标左键单击\""));
        let module = crate::epackager::read_json(&root.join("project/.module.json")).unwrap();
        assert_eq!(
            module["dependencies"][1]["fileName"],
            crate::eagent_tools::EXUI_LIBRARY_KEY
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "EXUI toolchain smoke fixture; run through scripts/test-exui-native.ps1"]
    fn exui_gui_fixture() {
        let root = std::path::PathBuf::from(
            std::env::var("EAICODING_EXUI_SMOKE_DIR").expect("EXUI smoke directory required"),
        );
        assert!(!root.exists(), "smoke output must be a new directory");
        let mut project = demo();
        project.backend = "exui".into();
        project.windows[0].title = "EXUI 2024.9.21".into();
        project.windows[0].events.push(GuiEvent {
            name: "创建完毕".into(),
            code: "_启动窗口.标题 ＝ 到文本 ({69,65,105,67,111,100,105,110,103,32,69,88,85,73,32,80,114,111,98,101})".into(),
        });
        if let Ok(marker) = std::env::var("EAICODING_EXUI_SMOKE_MARKER") {
            let literal = marker
                .as_bytes()
                .iter()
                .map(u8::to_string)
                .collect::<Vec<_>>()
                .join(",");
            project.windows[0]
                .events
                .last_mut()
                .unwrap()
                .code
                .push_str(&format!(
                "\r\n写到文件 (到文本 ({{{literal}}}), 到字节集 (到文本 ({{79,75}})))\r\n结束 ()"
            ));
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
        let e_root = std::path::PathBuf::from(
            std::env::var("EAICODING_EXUI_SMOKE_E_ROOT").expect("EXUI runtime required"),
        );
        crate::eagent_tools::prepare_exui_runtime(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/eroot/e.zip"),
            &e_root,
        )
        .unwrap();
        let binding = tauri::async_runtime::block_on(crate::support_library::prepare_exui_binding(
            &root, &e_root,
        ))
        .unwrap();
        let bound = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/eagent-tools/e-packager/e-packager.exe");
        fs::write(
            root.join("converter-path.txt"),
            bound.to_string_lossy().as_bytes(),
        )
        .unwrap();
        fs::write(
            root.join("exui-binding.json"),
            serde_json::to_vec_pretty(&binding).unwrap(),
        )
        .unwrap();
    }

    #[test]
    #[ignore = "native toolchain smoke fixture; run through scripts/test-native-gui.ps1"]
    fn native_gui_fixture() {
        let root = std::path::PathBuf::from(
            std::env::var("EAICODING_GUI_SMOKE_DIR").expect("smoke directory required"),
        );
        assert!(!root.exists(), "smoke output must be a new directory");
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
