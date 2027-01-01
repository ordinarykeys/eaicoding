//! Public window/control metadata from e-packager XML; opaque native properties stay on disk.
use quick_xml::{events::BytesStart, events::Event, Reader};
use serde_json::{json, Map, Value};

const MAX_DEPTH: usize = 96;
const MAX_ELEMENTS: usize = 100_000;
const MAX_CONTROLS: usize = 10_000;
const MAX_EVENTS: usize = 50_000;
const MAX_PROPERTY_BYTES: usize = 512;

#[derive(serde::Serialize)]
struct Control {
    index: usize,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    parent: Option<String>,
    parent_index: Option<usize>,
    children: Vec<usize>,
    bounds: Map<String, Value>,
    properties: Map<String, Value>,
    events: Vec<Value>,
    omitted_property_count: usize,
}

struct Frame {
    owner: Option<usize>,
    ignored: bool,
}

fn public_attribute(name: &str) -> bool {
    matches!(
        name,
        "名称"
            | "左边"
            | "顶边"
            | "宽度"
            | "高度"
            | "标题"
            | "文本"
            | "内容"
            | "备注"
            | "标记"
            | "可视"
            | "可见"
            | "可用"
            | "禁止"
            | "选中"
            | "选中状态"
            | "选择夹页"
            | "索引"
            | "处理器"
            | "父容器"
            | "父窗口"
            | "窗口类名"
            | "可停留焦点"
            | "顺序"
            | "快捷键"
            | "时钟周期"
    )
}

fn attributes(
    element: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
) -> Result<(Map<String, Value>, usize), String> {
    let mut result = Map::new();
    let mut omitted = 0;
    for attribute in element.attributes() {
        let attribute = attribute.map_err(|error| format!("xml_attribute:{error}"))?;
        let name = std::str::from_utf8(attribute.key.as_ref())
            .map_err(|error| format!("xml_attribute_name:{error}"))?;
        // Filter before allocating/unescaping multi-megabyte base64 property values.
        if !public_attribute(name) {
            omitted += 1;
            continue;
        }
        let identity = matches!(name, "名称" | "处理器" | "索引");
        if attribute.value.len() > MAX_PROPERTY_BYTES * 4 {
            if identity {
                return Err(format!("xml_identity_too_long:{name}"));
            }
            omitted += 1;
            continue;
        }
        let value = attribute
            .decode_and_unescape_value(reader.decoder())
            .map_err(|error| format!("xml_attribute_value:{error}"))?;
        if value.len() > MAX_PROPERTY_BYTES {
            if identity {
                return Err(format!("xml_identity_too_long:{name}"));
            }
            omitted += 1;
        } else {
            result.insert(name.into(), Value::String(value.into_owned()));
        }
    }
    Ok((result, omitted))
}

fn string_attribute(properties: &Map<String, Value>, key: &str) -> String {
    properties
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn number_or_text(value: &str) -> Value {
    value
        .parse::<i64>()
        .map_or_else(|_| Value::String(value.into()), |number| json!(number))
}
fn tab_page(tag: &str) -> bool {
    matches!(tag, "子夹" | "选择夹子夹" | "选择夹页" | "TabPage") || tag.ends_with(".子夹")
}

/// Produce a bounded flat tree with stable indices, explicit parent/child links and bindings.
pub fn summarize(content: &str) -> Result<Value, String> {
    let mut reader = Reader::from_str(content.trim_start_matches(char::from_u32(0xfeff).unwrap()));
    reader.config_mut().check_end_names = true;
    let mut stack: Vec<Frame> = Vec::new();
    let mut controls: Vec<Control> = Vec::new();
    let mut root_seen = false;
    let mut elements = 0;
    let mut event_count = 0;
    let mut event_definition_count = 0;
    let mut omitted_property_count = 0;
    loop {
        let event = reader
            .read_event()
            .map_err(|error| format!("xml_parse:{error}"))?;
        let empty = matches!(&event, Event::Empty(_));
        match event {
            Event::Start(element) | Event::Empty(element) => {
                elements += 1;
                if elements > MAX_ELEMENTS || stack.len() >= MAX_DEPTH {
                    return Err("xml_structure_limit".into());
                }
                let tag_bytes = element.name();
                let tag = std::str::from_utf8(tag_bytes.as_ref())
                    .map_err(|error| format!("xml_element_name:{error}"))?;
                if stack.is_empty() {
                    if root_seen {
                        return Err("xml_multiple_roots".into());
                    }
                    if tag != "窗口" {
                        return Err("xml_root_expected_window".into());
                    }
                    root_seen = true;
                }
                let owner = stack.last().and_then(|frame| frame.owner);
                let inherited_ignore = stack.last().is_some_and(|frame| frame.ignored);
                let definition = tag.ends_with(".事件定义");
                if definition && !inherited_ignore {
                    event_definition_count += 1;
                }
                let ignored = inherited_ignore || definition;
                let mut next_owner = owner;
                if !ignored {
                    let (mut properties, omitted) = attributes(&element, &reader)?;
                    if tag.ends_with(".事件") {
                        if let Some(owner) = owner {
                            event_count += 1;
                            if event_count > MAX_EVENTS {
                                return Err("xml_event_limit".into());
                            }
                            let name = string_attribute(&properties, "名称");
                            let handler = string_attribute(&properties, "处理器");
                            let index = properties
                                .get("索引")
                                .and_then(Value::as_str)
                                .map(number_or_text);
                            controls[owner]
                                .events
                                .push(json!({"name":name,"handler":handler,"index":index}));
                        }
                    } else if (tab_page(tag)
                        || (!tag.contains('.') && !matches!(tag, "事件" | "参数")))
                        && (properties.contains_key("名称") || tab_page(tag))
                    {
                        if controls.len() >= MAX_CONTROLS {
                            return Err("xml_control_limit".into());
                        }
                        let name = if tab_page(tag) && !properties.contains_key("名称") {
                            format!("{tag}#{}", controls.len())
                        } else {
                            string_attribute(&properties, "名称")
                        };
                        if name.is_empty() {
                            return Err("xml_control_name_empty".into());
                        }
                        properties.remove("名称");
                        let mut bounds = Map::new();
                        for (key, target) in [
                            ("左边", "left"),
                            ("顶边", "top"),
                            ("宽度", "width"),
                            ("高度", "height"),
                        ] {
                            if let Some(Value::String(value)) = properties.remove(key) {
                                bounds.insert(target.into(), number_or_text(&value));
                            }
                        }
                        let index = controls.len();
                        let parent = owner.map(|index| controls[index].name.clone());
                        controls.push(Control {
                            index,
                            name,
                            kind: tag.into(),
                            parent,
                            parent_index: owner,
                            children: Vec::new(),
                            bounds,
                            properties,
                            events: Vec::new(),
                            omitted_property_count: omitted,
                        });
                        if let Some(parent) = owner {
                            controls[parent].children.push(index);
                        }
                        omitted_property_count += omitted;
                        next_owner = Some(index);
                    }
                }
                if !empty {
                    stack.push(Frame {
                        owner: next_owner,
                        ignored,
                    });
                }
            }
            Event::End(_) => {
                if stack.pop().is_none() {
                    return Err("xml_unexpected_end".into());
                }
            }
            Event::DocType(_) => return Err("xml_doctype_not_supported".into()),
            Event::Text(text) if stack.is_empty() => {
                let bytes: &[u8] = text.as_ref();
                if bytes.iter().any(|byte| !byte.is_ascii_whitespace()) {
                    return Err("xml_text_outside_root".into());
                }
            }
            Event::CData(_) | Event::GeneralRef(_) if stack.is_empty() => {
                return Err("xml_text_outside_root".into());
            }
            Event::Eof => break,
            _ => (),
        }
    }
    if !stack.is_empty() {
        return Err("xml_unclosed_element".into());
    }
    if !root_seen
        || controls
            .first()
            .map_or(true, |control| control.kind != "窗口")
    {
        return Err("xml_window_missing".into());
    }
    let menu_count = controls
        .iter()
        .filter(|control| control.kind == "菜单")
        .count();
    let tab_page_count = controls
        .iter()
        .filter(|control| tab_page(&control.kind))
        .count();
    Ok(json!({
        "format":"epackager-xml",
        "name":controls[0].name,
        "type":controls[0].kind,
        "root":controls[0],
        "node_count":controls.len(),
        "control_count":controls.len() - menu_count - tab_page_count,
        "menu_count":menu_count,
        "tab_page_count":tab_page_count,
        "event_count":event_count,
        "event_definition_count":event_definition_count,
        "omitted_property_count":omitted_property_count,
        "controls":controls,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_nested_controls_menu_wrappers_entities_and_real_bindings() {
        let xml = concat!(
            "<窗口 名称=\"主窗口&amp;预览\" 左边=\"-8\" 顶边=\"12\" 宽度=\"640\" 高度=\"480\">",
            "<窗口.事件定义 控件类型=\"按钮\"><事件 名称=\"声明不等于绑定\"><参数 名称=\"p\"/></事件></窗口.事件定义>",
            "<窗口.事件 名称=\"创建完毕\" 索引=\"0\" 处理器=\"程序集::创建\"/>",
            "<分组框 名称=\"容器\" 左边=\"1\"><按钮Ex 名称=\"保存\" 标题=\"A &amp; B\" 左边=\"2\" 顶边=\"3\" 宽度=\"80\" 高度=\"24\">",
            "<按钮Ex.事件 名称=\"被单击\" 索引=\"-1\" 处理器=\"程序集::_保存_被单击\"/></按钮Ex></分组框>",
            "<窗口.菜单><菜单 名称=\"文件\"><菜单 名称=\"退出\"><菜单.事件 名称=\"单击\" 处理器=\"程序集::退出\"/></菜单></菜单></窗口.菜单></窗口>",
        );
        let parsed = summarize(xml).unwrap();
        assert_eq!(parsed["name"], "主窗口&预览");
        assert_eq!(parsed["node_count"], 5);
        assert_eq!(parsed["control_count"], 3);
        assert_eq!(parsed["menu_count"], 2);
        assert_eq!(parsed["event_count"], 3);
        assert_eq!(parsed["event_definition_count"], 1);
        assert_eq!(parsed["root"]["bounds"]["left"], -8);
        assert_eq!(parsed["root"]["children"], json!([1, 3]));
        let button = &parsed["controls"][2];
        assert_eq!(button["type"], "按钮Ex");
        assert_eq!(button["parent"], "容器");
        assert_eq!(button["parent_index"], 1);
        assert_eq!(button["properties"]["标题"], "A & B");
        assert_eq!(button["events"][0]["handler"], "程序集::_保存_被单击");
        assert_eq!(button["events"][0]["index"], -1);
        assert_eq!(parsed["controls"][4]["parent"], "文件");
    }

    #[test]
    fn tab_pages_keep_parentage_without_counting_as_native_controls() {
        let parsed = summarize("<窗口 名称=\"W\"><选择夹 名称=\"tabs\"><选择夹.子夹 标题=\"first\" 索引=\"0\"><按钮 名称=\"B\"/></选择夹.子夹></选择夹></窗口>").unwrap();
        assert_eq!(parsed["node_count"], 4);
        assert_eq!(parsed["control_count"], 3);
        assert_eq!(parsed["tab_page_count"], 1);
        assert_eq!(parsed["controls"][3]["parent_index"], 2);
        assert_eq!(parsed["controls"][2]["parent"], "tabs");
    }

    #[test]
    fn opaque_native_payloads_and_long_properties_do_not_enter_the_map() {
        let payload = "A".repeat(2 * 1024 * 1024);
        let xml = format!("<窗口 名称=\"W\" 扩展属性数据=\"{payload}\" 鼠标指针=\"AAAAAA==\" 标题=\"{payload}\"><标签 名称=\"L\"/></窗口>");
        let parsed = summarize(&xml).unwrap();
        assert_eq!(parsed["control_count"], 2);
        assert_eq!(parsed["omitted_property_count"], 3);
        assert!(parsed.to_string().len() < 2048);
        assert!(!parsed.to_string().contains("AAAAAA=="));
    }

    #[test]
    fn malformed_incomplete_or_unsafe_xml_is_reported() {
        for xml in [
            "<窗口 名称=\"W\"><按钮 名称=\"B\"></窗口>",
            "<窗口 名称=\"W\">",
            "<窗口 名称=\"W\"/><窗口 名称=\"X\"/>",
            "<!DOCTYPE 窗口 [<!ENTITY secret SYSTEM 'file:///private'>]><窗口 名称=\"W\"/>",
            "<窗口 名称=\"&unknown;\"/>",
            "<窗口/ >",
            "<NotAWindow/>",
            "",
        ] {
            assert!(summarize(xml).is_err(), "unexpected successful XML: {xml}");
        }
        let nested = format!(
            "<窗口 名称=\"W\">{}{}</窗口>",
            "<group>".repeat(MAX_DEPTH),
            "</group>".repeat(MAX_DEPTH)
        );
        assert!(summarize(&nested).is_err());
    }
}
