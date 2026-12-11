//! Lossless edits of e-packager window XML. All offsets refer to original UTF-8 bytes.
//! This module deliberately has no filesystem or packager side effects.
use std::collections::{BTreeMap, HashSet};
use std::ops::Range;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use quick_xml::{events::BytesStart, events::Event, Reader};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const MAX_DEPTH: usize = 96;
const MAX_ELEMENTS: usize = 100_000;
const MAX_IDENTITY_BYTES: usize = 256;
const MAX_INSERT_BYTES: usize = 64 * 1024;
const MAX_EVENT_SUMMARIES: usize = 200;
const NATIVE_ID: &str = "原生ID";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selector {
    pub name: Option<String>,
    pub native_id: Option<i32>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    SetAttributes {
        target: Selector,
        attributes: BTreeMap<String, String>,
    },
    Delete {
        target: Selector,
    },
    Move {
        target: Selector,
        before: Option<Selector>,
        after: Option<Selector>,
    },
    Insert {
        parent: Selector,
        before: Option<Selector>,
        after: Option<Selector>,
        xml: String,
    },
}

pub struct EditOutcome {
    pub bytes: Vec<u8>,
    pub changes: Value,
}

#[derive(Clone)]
struct Attribute {
    name: String,
    full: Range<usize>,
    value: Range<usize>,
    quote: u8,
}

struct Element {
    tag: String,
    span: Range<usize>,
    start_tag: Range<usize>,
    end_tag: Option<Range<usize>>,
    slash: Option<usize>,
    attributes: Vec<Attribute>,
    parent: Option<usize>,
    owner: Option<usize>,
    blocked: bool,
    name: Option<String>,
    native_id: Option<i32>,
    events: Vec<usize>,
}

struct Document {
    elements: Vec<Element>,
    controls: Vec<usize>,
    root: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Source,
    Fragment,
}

struct Patch {
    range: Range<usize>,
    replacement: Vec<u8>,
}

fn xml_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

fn xml_character(ch: char) -> bool {
    matches!(ch as u32, 0x9 | 0xa | 0xd | 0x20..=0xd7ff | 0xe000..=0xfffd | 0x10000..=0x10ffff)
}

fn name_start(ch: char) -> bool {
    matches!(ch, ':' | '_' | 'A'..='Z' | 'a'..='z')
        || matches!(ch as u32, 0xc0..=0xd6 | 0xd8..=0xf6 | 0xf8..=0x2ff | 0x370..=0x37d
            | 0x37f..=0x1fff | 0x200c..=0x200d | 0x2070..=0x218f | 0x2c00..=0x2fef
            | 0x3001..=0xd7ff | 0xf900..=0xfdcf | 0xfdf0..=0xfffd | 0x10000..=0xeffff)
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= MAX_IDENTITY_BYTES
        && chars.next().is_some_and(name_start)
        && chars.all(|ch| {
            name_start(ch)
                || matches!(ch, '-' | '.' | '0'..='9' | '\u{b7}')
                || matches!(ch as u32, 0x300..=0x36f | 0x203f..=0x2040)
        })
}

fn text(source: &[u8], range: Range<usize>) -> Result<&str, String> {
    std::str::from_utf8(&source[range]).map_err(|_| "unsupported_encoding:UTF-8_required".into())
}

fn decoded(source: &[u8], attribute: &Attribute) -> Result<String, String> {
    quick_xml::escape::unescape(text(source, attribute.value.clone())?)
        .map(|value| value.into_owned())
        .map_err(|_| "xml_attribute_value".into())
}

fn attribute<'a>(element: &'a Element, key: &str) -> Option<&'a Attribute> {
    element
        .attributes
        .iter()
        .find(|attribute| attribute.name == key)
}

fn tab_page(tag: &str) -> bool {
    matches!(tag, "子夹" | "选择夹子夹" | "选择夹页" | "TabPage") || tag.ends_with(".子夹")
}

fn property_node(tag: &str) -> bool {
    matches!(tag, "属性" | "属性数据" | "扩展属性" | "扩展属性数据")
        || tag.ends_with(".属性")
        || tag.ends_with(".属性数据")
}

// quick-xml establishes token boundaries and validates attribute syntax. The small
// lexical pass records exact value/whitespace spans, including quoted greater-than signs.
fn start_attributes(
    source: &[u8],
    span: Range<usize>,
    element: &BytesStart<'_>,
    mode: Mode,
) -> Result<(Vec<Attribute>, Option<usize>), String> {
    if source.get(span.start) != Some(&b'<') || source.get(span.end - 1) != Some(&b'>') {
        return Err("xml_token_span".into());
    }
    let mut cursor = span.start + 1 + element.name().as_ref().len();
    let stop = span.end - 1;
    let mut result = Vec::new();
    let mut slash = None;
    let mut keys = HashSet::new();
    loop {
        let whitespace = cursor;
        while cursor < stop && xml_space(source[cursor]) {
            cursor += 1;
        }
        if cursor == stop {
            break;
        }
        if source[cursor] == b'/' && cursor + 1 == stop {
            slash = Some(cursor);
            break;
        }
        if cursor == whitespace {
            return Err("xml_attribute_spacing".into());
        }
        let start = cursor;
        while cursor < stop && !xml_space(source[cursor]) && source[cursor] != b'=' {
            cursor += 1;
        }
        let key = text(source, start..cursor)?;
        if !valid_name(key) || !keys.insert(key.to_string()) {
            return Err("xml_attribute_name_or_duplicate".into());
        }
        while cursor < stop && xml_space(source[cursor]) {
            cursor += 1;
        }
        if cursor >= stop || source[cursor] != b'=' {
            return Err("xml_attribute_equals".into());
        }
        cursor += 1;
        while cursor < stop && xml_space(source[cursor]) {
            cursor += 1;
        }
        let quote = *source.get(cursor).ok_or("xml_attribute_quote")?;
        if !matches!(quote, b'"' | b'\'') || (mode == Mode::Fragment && quote != b'"') {
            return Err("xml_attribute_double_quotes_required".into());
        }
        cursor += 1;
        let value_start = cursor;
        while cursor < stop && source[cursor] != quote {
            if source[cursor] == b'<' {
                return Err("xml_attribute_literal_less_than".into());
            }
            cursor += 1;
        }
        if cursor >= stop {
            return Err("xml_attribute_unclosed".into());
        }
        let value = value_start..cursor;
        let unescaped = quick_xml::escape::unescape(text(source, value.clone())?)
            .map_err(|_| "xml_attribute_value")?;
        if !unescaped.chars().all(xml_character) {
            return Err("xml_invalid_character".into());
        }
        cursor += 1;
        result.push(Attribute {
            name: key.into(),
            full: whitespace..cursor,
            value,
            quote,
        });
    }
    let mut checked = element.attributes();
    for expected in &result {
        let parsed = checked
            .next()
            .ok_or("xml_attribute_span")?
            .map_err(|_| "xml_attribute_syntax")?;
        if parsed.key.as_ref() != expected.name.as_bytes()
            || parsed.value.as_ref() != &source[expected.value.clone()]
        {
            return Err("xml_attribute_span".into());
        }
    }
    if checked.next().is_some() {
        return Err("xml_attribute_syntax".into());
    }
    Ok((result, slash))
}

fn parse(source: &[u8], mode: Mode) -> Result<Document, String> {
    let content = std::str::from_utf8(source).map_err(|_| "unsupported_encoding:UTF-8_required")?;
    if !content.chars().all(xml_character) {
        return Err("xml_invalid_character_or_encoding".into());
    }
    let bom = usize::from(source.starts_with(&[0xef, 0xbb, 0xbf])) * 3;
    if mode == Mode::Fragment && bom != 0 {
        return Err("insert_bom_not_allowed".into());
    }
    let mut reader = Reader::from_reader(&source[bom..]);
    reader.config_mut().check_end_names = true;
    reader.config_mut().check_comments = true;
    let mut elements: Vec<Element> = Vec::new();
    let mut controls = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut root = None;
    let mut declaration_seen = false;
    loop {
        let start = bom + reader.buffer_position() as usize;
        let event = reader
            .read_event()
            .map_err(|_| format!("xml_parse_at:{start}"))?;
        let end = bom + reader.buffer_position() as usize;
        let empty = matches!(&event, Event::Empty(_));
        match event {
            Event::Start(raw) | Event::Empty(raw) => {
                if elements.len() >= MAX_ELEMENTS || stack.len() >= MAX_DEPTH {
                    return Err("xml_structure_limit".into());
                }
                let tag_bytes = raw.name();
                let tag = std::str::from_utf8(tag_bytes.as_ref())
                    .map_err(|_| "xml_tag_encoding")?
                    .to_string();
                if !valid_name(&tag) {
                    return Err("xml_element_name".into());
                }
                let parent = stack.last().copied();
                if parent.is_none() && root.is_some() {
                    return Err("xml_multiple_roots".into());
                }
                let (attributes, slash) = start_attributes(source, start..end, &raw, mode)?;
                if empty != slash.is_some() {
                    return Err("xml_empty_tag_span".into());
                }
                let parent_owner = parent.and_then(|index| elements[index].owner);
                let inherited_blocked = parent.is_some_and(|index| elements[index].blocked);
                let event_tag = tag.ends_with(".事件") || tag == "事件";
                let parameter = tag == "参数" || tag.ends_with(".参数");
                let definition = tag == "事件定义" || tag.ends_with(".事件定义");
                let blocked = inherited_blocked
                    || event_tag
                    || parameter
                    || definition
                    || property_node(&tag);
                let name_attr = attributes.iter().find(|attr| attr.name == "名称");
                let control =
                    !blocked && !tag.contains('.') && !tab_page(&tag) && name_attr.is_some();
                let name = if control {
                    let attr = name_attr.ok_or("xml_control_name_missing")?;
                    if attr.value.len() > MAX_IDENTITY_BYTES * 6 {
                        return Err("xml_control_name_too_long".into());
                    }
                    let name = decoded(source, attr)?;
                    if name.is_empty() || name.len() > MAX_IDENTITY_BYTES {
                        return Err("xml_control_name_invalid".into());
                    }
                    Some(name)
                } else {
                    None
                };
                let native_id = if control && mode == Mode::Source {
                    attributes
                        .iter()
                        .find(|attr| attr.name == NATIVE_ID)
                        .map(|attr| {
                            decoded(source, attr)?
                                .parse::<i32>()
                                .map_err(|_| "xml_native_id_invalid".to_string())
                        })
                        .transpose()?
                } else {
                    None
                };
                if parent.is_none() {
                    if !control
                        || (mode == Mode::Source && tag != "窗口")
                        || (mode == Mode::Fragment && tag == "窗口")
                    {
                        return Err(if mode == Mode::Source {
                            "xml_root_expected_window"
                        } else {
                            "insert_control_subtree_required"
                        }
                        .into());
                    }
                }
                if mode == Mode::Fragment {
                    let allowed_parameter =
                        parameter && inherited_blocked && parent_owner.is_some();
                    if definition
                        || !(control || (event_tag && parent_owner.is_some()) || allowed_parameter)
                    {
                        return Err("insert_control_or_event_required".into());
                    }
                    if tag == "窗口" {
                        return Err("insert_window_not_allowed".into());
                    }
                }
                let index = elements.len();
                let owner = if control { Some(index) } else { parent_owner };
                elements.push(Element {
                    tag,
                    span: start..end,
                    start_tag: start..end,
                    end_tag: None,
                    slash,
                    attributes,
                    parent,
                    owner,
                    blocked,
                    name,
                    native_id,
                    events: Vec::new(),
                });
                if root.is_none() {
                    root = Some(index);
                }
                if control {
                    controls.push(index);
                }
                if event_tag && !inherited_blocked {
                    if let Some(owner) = parent_owner {
                        elements[owner].events.push(index);
                    }
                }
                if !empty {
                    stack.push(index);
                }
            }
            Event::End(_) => {
                let index = stack.pop().ok_or("xml_unexpected_end")?;
                elements[index].span.end = end;
                elements[index].end_tag = Some(start..end);
            }
            Event::Decl(declaration) => {
                if mode == Mode::Fragment || declaration_seen || start != bom || root.is_some() {
                    return Err("xml_declaration_position".into());
                }
                declaration_seen = true;
                if let Some(encoding) = declaration.encoding() {
                    let encoding = encoding.map_err(|_| "xml_declaration_encoding")?;
                    if !encoding.as_ref().eq_ignore_ascii_case(b"UTF-8") {
                        return Err("unsupported_encoding:UTF-8_required".into());
                    }
                }
            }
            Event::DocType(_) => return Err("xml_doctype_not_supported".into()),
            Event::Comment(_) | Event::CData(_) | Event::PI(_) if mode == Mode::Fragment => {
                return Err("insert_comments_cdata_pi_not_allowed".into());
            }
            Event::Text(value) => {
                let bytes: &[u8] = value.as_ref();
                if (stack.is_empty() || mode == Mode::Fragment)
                    && bytes.iter().any(|byte| !xml_space(*byte))
                {
                    return Err("xml_nonempty_text_not_allowed".into());
                }
                if bytes.windows(3).any(|part| part == b"]]>") {
                    return Err("xml_invalid_text".into());
                }
            }
            Event::GeneralRef(reference) => {
                let reference =
                    std::str::from_utf8(reference.as_ref()).map_err(|_| "xml_reference")?;
                let escaped = format!("&{reference};");
                let value = quick_xml::escape::unescape(&escaped).map_err(|_| "xml_reference")?;
                if !value.chars().all(xml_character) {
                    return Err("xml_invalid_character".into());
                }
                if (stack.is_empty() || mode == Mode::Fragment)
                    && value.as_bytes().iter().any(|byte| !xml_space(*byte))
                {
                    return Err("xml_nonempty_text_not_allowed".into());
                }
            }
            Event::CData(_) if stack.is_empty() => return Err("xml_text_outside_root".into()),
            Event::Eof => break,
            _ => (),
        }
    }
    if !stack.is_empty() {
        return Err("xml_unclosed_element".into());
    }
    let root = root.ok_or("xml_window_missing")?;
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    for &index in &controls {
        let node = &elements[index];
        if !names.insert(node.name.as_deref().ok_or("xml_control_name_missing")?) {
            return Err("duplicate_control_name".into());
        }
        if let Some(id) = node.native_id {
            if !ids.insert(id) {
                return Err("duplicate_native_id".into());
            }
        }
    }
    Ok(Document {
        elements,
        controls,
        root,
    })
}

fn select(document: &Document, selector: &Selector) -> Result<usize, String> {
    if selector.name.is_none() && selector.native_id.is_none() {
        return Err("selector_empty".into());
    }
    if selector
        .name
        .as_ref()
        .is_some_and(|name| name.is_empty() || name.len() > MAX_IDENTITY_BYTES)
    {
        return Err("selector_name_invalid".into());
    }
    let mut matches = document.controls.iter().copied().filter(|&index| {
        let node = &document.elements[index];
        selector
            .name
            .as_ref()
            .map_or(true, |name| node.name.as_ref() == Some(name))
            && selector
                .native_id
                .map_or(true, |id| node.native_id == Some(id))
    });
    let result = matches.next().ok_or("selector_not_found")?;
    if matches.next().is_some() {
        return Err("selector_ambiguous".into());
    }
    Ok(result)
}

fn summarized_attribute(source: &[u8], attribute: &Attribute) -> Result<Value, String> {
    let raw = &source[attribute.value.clone()];
    if raw.len() > 256 || attribute.name == "扩展属性数据" {
        return Ok(json!({"length":raw.len(), "sha256":format!("{:x}", Sha256::digest(raw))}));
    }
    Ok(Value::String(decoded(source, attribute)?))
}

fn parent_name(document: &Document, index: usize) -> Option<&str> {
    document.elements[index]
        .parent
        .and_then(|parent| document.elements[parent].owner)
        .and_then(|owner| document.elements[owner].name.as_deref())
}

fn bounds(source: &[u8], element: &Element) -> Result<Value, String> {
    let mut result = Map::new();
    for (key, output) in [
        ("左边", "left"),
        ("顶边", "top"),
        ("宽度", "width"),
        ("高度", "height"),
    ] {
        if let Some(attr) = attribute(element, key) {
            let value = summarized_attribute(source, attr)?;
            let value = match &value {
                Value::String(text) => text
                    .parse::<i64>()
                    .map_or(value.clone(), |number| json!(number)),
                _ => value,
            };
            result.insert(output.into(), value);
        }
    }
    Ok(Value::Object(result))
}

fn descriptor(source: &[u8], document: &Document, index: usize) -> Result<Value, String> {
    let element = &document.elements[index];
    Ok(
        json!({"name":element.name, "native_id":element.native_id, "type":element.tag,
        "parent":parent_name(document, index), "bounds":bounds(source, element)?}),
    )
}

fn inspect_node(source: &[u8], document: &Document, index: usize) -> Result<Value, String> {
    let element = &document.elements[index];
    let mut value = descriptor(source, document, index)?;
    let mut attributes = Map::new();
    for attr in &element.attributes {
        attributes.insert(attr.name.clone(), summarized_attribute(source, attr)?);
    }
    let mut events = Vec::new();
    for &event_index in element.events.iter().take(MAX_EVENT_SUMMARIES) {
        let event = &document.elements[event_index];
        let mut binding = Map::new();
        for (key, output) in [("名称", "name"), ("处理器", "handler"), ("索引", "index")] {
            if let Some(attr) = attribute(event, key) {
                binding.insert(output.into(), summarized_attribute(source, attr)?);
            }
        }
        events.push(Value::Object(binding));
    }
    value["attributes"] = Value::Object(attributes);
    value["events"] = Value::Array(events);
    value["event_count"] = json!(element.events.len());
    value["omitted_event_count"] = json!(element.events.len().saturating_sub(MAX_EVENT_SUMMARIES));
    value["parent_native_id"] = json!(element
        .parent
        .and_then(|parent| document.elements[parent].owner)
        .and_then(|owner| document.elements[owner].native_id));
    value["parent_type"] = json!(element.parent.map(|parent| &document.elements[parent].tag));
    Ok(value)
}

/// Inspect a selected control subtree (including its root), or all window controls.
/// Long values are represented by raw UTF-8 byte length and SHA-256, never copied.
pub fn inspect(
    source: &[u8],
    selector: Option<&Selector>,
    offset: usize,
    limit: usize,
) -> Result<Value, String> {
    if !(1..=200).contains(&limit) {
        return Err("inspect_limit_must_be_1_to_200".into());
    }
    let document = parse(source, Mode::Source)?;
    let scope = selector
        .map(|selector| select(&document, selector))
        .transpose()?;
    let matching: Vec<usize> = document
        .controls
        .iter()
        .copied()
        .filter(|&index| {
            scope.map_or(true, |root| {
                let span = &document.elements[root].span;
                let node = &document.elements[index];
                span.start <= node.span.start && node.span.end <= span.end
            })
        })
        .collect();
    let nodes: Vec<Value> = matching
        .iter()
        .skip(offset)
        .take(limit)
        .map(|&index| inspect_node(source, &document, index))
        .collect::<Result<_, _>>()?;
    let next = offset.saturating_add(nodes.len());
    Ok(
        json!({"nodes":nodes,"total":matching.len(),"next_offset":if next < matching.len() { Some(next) } else { None }}),
    )
}

fn apply(source: &[u8], mut patches: Vec<Patch>) -> Result<Vec<u8>, String> {
    patches.sort_by(|a, b| {
        a.range
            .start
            .cmp(&b.range.start)
            .then(a.range.end.cmp(&b.range.end))
    });
    let mut output = Vec::with_capacity(source.len());
    let mut cursor = 0;
    for patch in patches {
        if patch.range.start < cursor
            || patch.range.end < patch.range.start
            || patch.range.end > source.len()
        {
            return Err("xml_overlapping_patch".into());
        }
        output.extend_from_slice(&source[cursor..patch.range.start]);
        output.extend_from_slice(&patch.replacement);
        cursor = patch.range.end;
    }
    output.extend_from_slice(&source[cursor..]);
    Ok(output)
}

fn escaped(value: &str, quote: u8) -> Result<Vec<u8>, String> {
    let mut output = String::with_capacity(value.len());
    for ch in value.chars() {
        if !xml_character(ch) {
            return Err("xml_invalid_attribute_character".into());
        }
        match ch {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' if quote == b'"' => output.push_str("&quot;"),
            '\'' if quote == b'\'' => output.push_str("&apos;"),
            '\r' => output.push_str("&#13;"),
            '\n' => output.push_str("&#10;"),
            '\t' => output.push_str("&#9;"),
            _ => output.push(ch),
        }
    }
    Ok(output.into_bytes())
}

// Remove indentation and EOL only if both sides of the subtree occupy their own
// line. A neighboring tag, comment, or non-whitespace byte is always protected.
fn standalone_span(source: &[u8], span: Range<usize>) -> Range<usize> {
    let mut start = span.start;
    while start > 0 && !matches!(source[start - 1], b'\r' | b'\n') {
        start -= 1;
    }
    if source[start..span.start]
        .iter()
        .any(|byte| !matches!(*byte, b' ' | b'\t'))
    {
        return span;
    }
    let mut end = span.end;
    while end < source.len() && matches!(source[end], b' ' | b'\t') {
        end += 1;
    }
    if end == source.len() {
        return start..end;
    }
    match source[end] {
        b'\r' => {
            end += 1;
            if source.get(end) == Some(&b'\n') {
                end += 1;
            }
        }
        b'\n' => end += 1,
        _ => return span,
    }
    start..end
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|part| part == needle)
}

fn opaque_references(
    source: &[u8],
    document: &Document,
    target: usize,
    deleting: bool,
) -> Result<(), String> {
    let span = &document.elements[target].span;
    let identities: Vec<&Element> = if deleting {
        document
            .controls
            .iter()
            .map(|&index| &document.elements[index])
            .filter(|node| span.start <= node.span.start && node.span.end <= span.end)
            .collect()
    } else {
        vec![&document.elements[target]]
    };
    let mut needles: Vec<Vec<u8>> = Vec::new();
    for node in identities {
        if let Some(id) = node.native_id {
            needles.push(id.to_le_bytes().to_vec());
        }
        if let Some(name) = &node.name {
            needles.push(name.encode_utf16().flat_map(u16::to_le_bytes).collect());
        }
    }
    for (index, node) in document.elements.iter().enumerate() {
        if (deleting && span.start <= node.span.start && node.span.end <= span.end)
            || (!deleting && index == target)
        {
            continue;
        }
        if let Some(attr) = attribute(node, "扩展属性数据") {
            let raw = decoded(source, attr)?;
            let compact: Vec<u8> = raw.bytes().filter(|byte| !xml_space(*byte)).collect();
            let bytes = STANDARD
                .decode(&compact)
                .map_err(|_| "opaque_reference:unreadable_extension_data")?;
            if needles.iter().any(|needle| contains_bytes(&bytes, needle)) {
                return Err("opaque_reference".into());
            }
        }
    }
    Ok(())
}

fn anchor(
    document: &Document,
    before: &Option<Selector>,
    after: &Option<Selector>,
    required: bool,
) -> Result<Option<(usize, bool)>, String> {
    match (before, after) {
        (Some(selector), None) => Ok(Some((select(document, selector)?, true))),
        (None, Some(selector)) => Ok(Some((select(document, selector)?, false))),
        (None, None) if !required => Ok(None),
        _ => Err("exactly_one_before_or_after_required".into()),
    }
}

fn change(
    source: &[u8],
    document: &Document,
    index: usize,
    op: &str,
    deleted: usize,
) -> Result<Value, String> {
    let mut result = descriptor(source, document, index)?;
    result["op"] = json!(op);
    result["deleted_count"] = json!(deleted);
    Ok(result)
}

fn one_edit(
    source: &[u8],
    document: &Document,
    operation: &Operation,
) -> Result<(Vec<u8>, Value), String> {
    match operation {
        Operation::SetAttributes { target, attributes } => {
            let index = select(document, target)?;
            let node = &document.elements[index];
            if attributes.is_empty() {
                return Err("set_attributes_empty".into());
            }
            if attributes.contains_key(NATIVE_ID) {
                return Err("native_id_immutable".into());
            }
            if attributes.contains_key("扩展属性数据") {
                return Err("opaque_attribute_immutable:extension_data_requires_codec".into());
            }
            if let Some(name) = attributes.get("名称") {
                if name.is_empty() || name.len() > MAX_IDENTITY_BYTES {
                    return Err("xml_control_name_invalid".into());
                }
                if node.name.as_ref() != Some(name) {
                    opaque_references(source, document, index, false)?;
                }
            }
            let mut patches = Vec::new();
            let mut additions = Vec::new();
            for (key, value) in attributes {
                if !valid_name(key) {
                    return Err("xml_attribute_name".into());
                }
                if let Some(attr) = attribute(node, key) {
                    if decoded(source, attr)? != *value {
                        patches.push(Patch {
                            range: attr.value.clone(),
                            replacement: escaped(value, attr.quote)?,
                        });
                    }
                } else {
                    additions.extend_from_slice(format!(" {key}=\"").as_bytes());
                    additions.extend_from_slice(&escaped(value, b'"')?);
                    additions.push(b'"');
                }
            }
            let position = node.slash.unwrap_or(node.start_tag.end - 1);
            if !additions.is_empty() {
                patches.push(Patch {
                    range: position..position,
                    replacement: additions,
                });
            }
            let output = apply(source, patches)?;
            let parsed = parse(&output, Mode::Source)?;
            let mut summary = change(&output, &parsed, index, "set_attributes", 0)?;
            summary["previous_name"] = json!(node.name);
            summary["attributes"] = json!(attributes.keys().collect::<Vec<_>>());
            Ok((output, summary))
        }
        Operation::Delete { target } => {
            let index = select(document, target)?;
            if index == document.root {
                return Err("root_delete_forbidden".into());
            }
            opaque_references(source, document, index, true)?;
            let node = &document.elements[index];
            let count = document
                .controls
                .iter()
                .filter(|&&child| {
                    let child = &document.elements[child];
                    node.span.start <= child.span.start && child.span.end <= node.span.end
                })
                .count();
            let summary = change(source, document, index, "delete", count)?;
            let output = apply(
                source,
                vec![Patch {
                    range: standalone_span(source, node.span.clone()),
                    replacement: Vec::new(),
                }],
            )?;
            Ok((output, summary))
        }
        Operation::Move {
            target,
            before,
            after,
        } => {
            let index = select(document, target)?;
            if index == document.root {
                return Err("root_move_forbidden".into());
            }
            let (anchor_index, is_before) =
                anchor(document, before, after, true)?.ok_or("move_anchor_missing")?;
            let node = &document.elements[index];
            let sibling = &document.elements[anchor_index];
            if index == anchor_index {
                return Err("move_anchor_is_target".into());
            }
            if node.parent != sibling.parent {
                return Err("move_same_parent_required".into());
            }
            let moving = standalone_span(source, node.span.clone());
            let sibling_span = standalone_span(source, sibling.span.clone());
            let destination = if is_before {
                sibling_span.start
            } else {
                sibling_span.end
            };
            if moving.start < destination && destination < moving.end {
                return Err("move_overlapping_anchor".into());
            }
            let mut output = source.to_vec();
            let bytes = output.drain(moving.clone()).collect::<Vec<_>>();
            let adjusted = if destination >= moving.end {
                destination - moving.len()
            } else {
                destination
            };
            output.splice(adjusted..adjusted, bytes);
            let mut summary = change(source, document, index, "move", 0)?;
            summary[if is_before { "before" } else { "after" }] = json!(sibling.name);
            Ok((output, summary))
        }
        Operation::Insert {
            parent,
            before,
            after,
            xml,
        } => {
            let parent_index = select(document, parent)?;
            let parent_node = &document.elements[parent_index];
            let anchor = anchor(document, before, after, false)?;
            if let Some((index, _)) = anchor {
                if document.elements[index].parent != Some(parent_index) {
                    return Err("insert_anchor_direct_child_required".into());
                }
            }
            if xml.len() > MAX_INSERT_BYTES {
                return Err("insert_xml_exceeds_64_kib".into());
            }
            let fragment = parse(xml.as_bytes(), Mode::Fragment)?;
            let mut strips = Vec::new();
            for element in &fragment.elements {
                if let Some(attr) = attribute(element, "扩展属性数据") {
                    if !decoded(xml.as_bytes(), attr)?.is_empty() {
                        return Err("opaque_insert_requires_codec".into());
                    }
                }
                if let Some(attr) = attribute(element, NATIVE_ID) {
                    strips.push(Patch {
                        range: attr.full.clone(),
                        replacement: Vec::new(),
                    });
                }
            }
            let fragment_bytes = apply(xml.as_bytes(), strips)?;
            let inserted_name = fragment.elements[fragment.root]
                .name
                .clone()
                .ok_or("insert_control_name_missing")?;
            let mut patches = Vec::new();
            if let Some(slash) = parent_node.slash {
                let mut replacement = fragment_bytes;
                replacement.extend_from_slice(format!("</{}>", parent_node.tag).as_bytes());
                patches.push(Patch {
                    range: slash..slash + 1,
                    replacement: Vec::new(),
                });
                patches.push(Patch {
                    range: parent_node.span.end..parent_node.span.end,
                    replacement,
                });
            } else {
                let position = match anchor {
                    Some((index, true)) => document.elements[index].span.start,
                    Some((index, false)) => document.elements[index].span.end,
                    None => {
                        parent_node
                            .end_tag
                            .as_ref()
                            .ok_or("insert_parent_end_missing")?
                            .start
                    }
                };
                patches.push(Patch {
                    range: position..position,
                    replacement: fragment_bytes,
                });
            }
            let output = apply(source, patches)?;
            let parsed = parse(&output, Mode::Source)?;
            let inserted = select(
                &parsed,
                &Selector {
                    name: Some(inserted_name),
                    native_id: None,
                },
            )?;
            let mut summary = change(&output, &parsed, inserted, "insert", 0)?;
            summary["inserted_count"] = json!(fragment.controls.len());
            summary["removed_native_id_count"] = json!(fragment
                .elements
                .iter()
                .filter(|element| attribute(element, NATIVE_ID).is_some())
                .count());
            Ok((output, summary))
        }
    }
}

/// Execute 1–50 operations sequentially in memory. Any failure discards the entire
/// outcome; callers receive bytes only after every operation has been reparsed.
pub fn edit(source: &[u8], operations: &[Operation]) -> Result<EditOutcome, String> {
    if !(1..=50).contains(&operations.len()) {
        return Err("operation_count_must_be_1_to_50".into());
    }
    let mut document = parse(source, Mode::Source)?;
    let mut bytes = source.to_vec();
    let mut changes = Vec::new();
    let mut deleted_count = 0u64;
    for (index, operation) in operations.iter().enumerate() {
        let (next, summary) = one_edit(&bytes, &document, operation)
            .map_err(|error| format!("operation_{}:{error}", index + 1))?;
        document = parse(&next, Mode::Source)
            .map_err(|error| format!("operation_{}:{error}", index + 1))?;
        deleted_count += summary["deleted_count"].as_u64().unwrap_or(0);
        changes.push(summary);
        bytes = next;
    }
    Ok(EditOutcome {
        bytes,
        changes: json!({"operation_count":changes.len(), "deleted_count":deleted_count, "operations":changes}),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &str) -> Selector {
        Selector {
            name: Some(name.into()),
            native_id: None,
        }
    }
    fn identified(id: i32) -> Selector {
        Selector {
            name: None,
            native_id: Some(id),
        }
    }
    fn set(name: &str, key: &str, value: &str) -> Operation {
        Operation::SetAttributes {
            target: named(name),
            attributes: BTreeMap::from([(key.into(), value.into())]),
        }
    }
    fn delete(name: &str) -> Operation {
        Operation::Delete {
            target: named(name),
        }
    }
    fn insert(parent: &str, xml: &str) -> Operation {
        Operation::Insert {
            parent: named(parent),
            before: None,
            after: None,
            xml: xml.into(),
        }
    }
    fn names(source: &[u8]) -> Vec<String> {
        inspect(source, None, 0, 200).unwrap()["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["name"].as_str().unwrap().into())
            .collect()
    }
    fn failure(source: &[u8], operation: Operation) -> String {
        edit(source, &[operation]).err().unwrap()
    }

    #[test]
    fn preserves_large_native_payload_and_all_unedited_bytes() {
        let payload = STANDARD.encode(vec![0x5a; 87_123]);
        let source = format!(
            concat!(
                "\u{feff}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n",
                "<窗口 名称=\"W\" 原生ID=\"1\" 扩展属性数据=\"{}\">\n",
                "  <按钮EX 名称=\"A\" 原生ID=\"73\" 左边=\"1\" 标题=\"a > b\">",
                "<按钮EX.事件 名称=\"单击\" 处理器=\"C::f\"/></按钮EX>\r\n",
                "  <标签 名称=\"remove\"/>\n</窗口>\r\n"
            ),
            payload
        );
        let result = edit(
            source.as_bytes(),
            &[set("A", "左边", "17"), delete("remove")],
        )
        .unwrap();
        let expected = source
            .replacen("左边=\"1\"", "左边=\"17\"", 1)
            .replace("  <标签 名称=\"remove\"/>\n", "");
        assert_eq!(result.bytes, expected.as_bytes());
        assert!(result.bytes.len() > 87_000);
        assert!(!result.changes.to_string().contains(&payload));
        assert_eq!(result.changes["deleted_count"], 1);
        assert_eq!(result.changes["operations"][0]["bounds"]["left"], 17);
        let page = inspect(&result.bytes, None, 0, 1).unwrap();
        assert_eq!(
            page["nodes"][0]["attributes"]["扩展属性数据"]["length"],
            payload.len()
        );
        assert_eq!(
            page["nodes"][0]["attributes"]["扩展属性数据"]["sha256"],
            format!("{:x}", Sha256::digest(payload.as_bytes()))
        );
        assert!(page.to_string().len() < 1500);
    }

    #[test]
    fn nested_same_tags_and_self_closing_events_have_complete_spans() {
        let source = concat!(
            r#"<窗口 名称="W"><分组框 名称="G" 标题="a > b"><分组框 名称="inner">"#,
            r#"<按钮 名称="A"><按钮.事件 名称="单击"/><按钮.事件 名称="释放"/></按钮>"#,
            r#"</分组框><分组框 名称="last"/></分组框><标签 名称="safe" 标题="keep > this"/></窗口>"#
        );
        let result = edit(source.as_bytes(), &[delete("G")]).unwrap();
        assert_eq!(
            result.bytes,
            r#"<窗口 名称="W"><标签 名称="safe" 标题="keep > this"/></窗口>"#.as_bytes()
        );
        assert_eq!(result.changes["deleted_count"], 4);
        assert_eq!(
            inspect(source.as_bytes(), Some(&named("A")), 0, 1).unwrap()["nodes"][0]["events"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn bom_mixed_eol_and_neighboring_comment_are_preserved() {
        let source =
            "\u{feff}<窗口 名称=\"W\">\r\n\t<按钮 名称=\"A\"/>\r  <标签 名称=\"B\"/>\n</窗口>\r\n";
        let result = edit(source.as_bytes(), &[delete("A")]).unwrap();
        assert_eq!(
            result.bytes,
            "\u{feff}<窗口 名称=\"W\">\r\n  <标签 名称=\"B\"/>\n</窗口>\r\n".as_bytes()
        );
        let inline =
            "<窗口 名称=\"W\">\n  <按钮 名称=\"A\"/><!--protected--> <标签 名称=\"B\"/>\n</窗口>";
        assert_eq!(
            edit(inline.as_bytes(), &[delete("A")]).unwrap().bytes,
            inline.replace("<按钮 名称=\"A\"/>", "").as_bytes()
        );
    }

    #[test]
    fn set_attributes_preserves_quotes_order_entities_and_identity() {
        let source = r#"<窗口 名称="W"><按钮 标题='old > value' 原生ID="73" 名称="A" 保留="&amp;" /></窗口>"#;
        let result = edit(
            source.as_bytes(),
            &[set("A", "标题", "new > O'Reilly & \"ok\"")],
        )
        .unwrap();
        let expected = r#"<窗口 名称="W"><按钮 标题='new &gt; O&apos;Reilly &amp; "ok"' 原生ID="73" 名称="A" 保留="&amp;" /></窗口>"#;
        assert_eq!(result.bytes, expected.as_bytes());
        assert_eq!(
            inspect(&result.bytes, Some(&identified(73)), 0, 1).unwrap()["nodes"][0]["name"],
            "A"
        );
        assert!(
            failure(source.as_bytes(), set("A", NATIVE_ID, "74")).contains("native_id_immutable")
        );
        let unchanged = edit(source.as_bytes(), &[set("A", "保留", "&")]).unwrap();
        assert_eq!(unchanged.bytes, source.as_bytes());
        let multiline = edit(source.as_bytes(), &[set("A", "新增", "x\r\ny\tz")]).unwrap();
        let inspected = inspect(&multiline.bytes, Some(&named("A")), 0, 1).unwrap();
        assert_eq!(inspected["nodes"][0]["attributes"]["新增"], "x\r\ny\tz");
    }

    #[test]
    fn selectors_require_a_unique_real_control_and_match_both_fields() {
        let source = concat!(
            r#"<窗口 名称="W" 原生ID="1"><窗口.事件定义><事件 名称="A"><参数 名称="A"/>"#,
            r#"<按钮 名称="shadow" 原生ID="2"/></事件></窗口.事件定义>"#,
            r#"<窗口.事件 名称="A" 处理器="C::f"><参数 名称="A"/></窗口.事件>"#,
            r#"<按钮 名称="A" 原生ID="2"/><按钮 名称="B" 原生ID="3"/></窗口>"#
        );
        let page = inspect(source.as_bytes(), None, 0, 200).unwrap();
        assert_eq!(page["total"], 3);
        assert_eq!(page["nodes"][0]["event_count"], 1);
        assert_eq!(
            inspect(source.as_bytes(), Some(&identified(2)), 0, 1).unwrap()["nodes"][0]["name"],
            "A"
        );
        let mismatch = Selector {
            name: Some("A".into()),
            native_id: Some(3),
        };
        assert!(inspect(source.as_bytes(), Some(&mismatch), 0, 1)
            .err()
            .unwrap()
            .contains("selector_not_found"));
        for selector in [
            named("missing"),
            named("shadow"),
            Selector {
                name: None,
                native_id: None,
            },
        ] {
            assert!(inspect(source.as_bytes(), Some(&selector), 0, 1).is_err());
        }
        for duplicate in [
            r#"<窗口 名称="W"><按钮 名称="A"/><标签 名称="A"/></窗口>"#,
            r#"<窗口 名称="W" 原生ID="1"><按钮 名称="A" 原生ID="1"/></窗口>"#,
        ] {
            assert!(inspect(duplicate.as_bytes(), None, 0, 1).is_err());
        }
        assert!(
            failure(source.as_bytes(), set("A", "名称", "B")).contains("duplicate_control_name")
        );
    }

    #[test]
    fn new_subtrees_strip_every_native_id_and_expand_empty_parent_losslessly() {
        let source =
            r#"<窗口 名称="W" 原生ID="1"><分组框 名称="P" 原生ID="2" 标题="keep > this" /></窗口>"#;
        let new_xml = concat!(
            r#"<分组框 原生ID="1" 名称="G"><按钮 名称="B" 原生ID="2">"#,
            r#"<按钮.事件 原生ID="3" 名称="单击" 处理器="C::click"><参数 名称="x" 原生ID="4"/></按钮.事件>"#,
            r#"</按钮></分组框>"#
        );
        let result = edit(source.as_bytes(), &[insert("P", new_xml)]).unwrap();
        let expected = concat!(
            r#"<窗口 名称="W" 原生ID="1"><分组框 名称="P" 原生ID="2" 标题="keep > this" >"#,
            r#"<分组框 名称="G"><按钮 名称="B"><按钮.事件 名称="单击" 处理器="C::click"><参数 名称="x"/></按钮.事件>"#,
            r#"</按钮></分组框></分组框></窗口>"#
        );
        assert_eq!(result.bytes, expected.as_bytes());
        assert_eq!(
            result.changes["operations"][0]["removed_native_id_count"],
            4
        );
        let page = inspect(&result.bytes, Some(&named("G")), 0, 200).unwrap();
        assert_eq!(page["total"], 2);
        assert_eq!(page["nodes"][0]["native_id"], Value::Null);
        assert_eq!(page["nodes"][1]["events"][0]["handler"], "C::click");
        assert_eq!(
            inspect(&result.bytes, Some(&identified(2)), 0, 1).unwrap()["nodes"][0]["name"],
            "P"
        );
    }

    #[test]
    fn protects_window_root_but_allows_ordinary_attributes() {
        let source = r#"<窗口 名称="W" 原生ID="1"><按钮 名称="A"/></窗口>"#.as_bytes();
        assert!(failure(source, delete("W")).contains("root_delete_forbidden"));
        assert!(failure(
            source,
            Operation::Move {
                target: named("W"),
                before: Some(named("A")),
                after: None
            }
        )
        .contains("root_move_forbidden"));
        let result = edit(source, &[set("W", "标题", "changed")]).unwrap();
        assert_eq!(
            inspect(&result.bytes, None, 0, 1).unwrap()["nodes"][0]["attributes"]["标题"],
            "changed"
        );
    }

    #[test]
    fn private_payloads_are_preserved_and_cannot_be_copied_as_new_identity() {
        let source =
            r#"<窗口 名称="W"><按钮 名称="B" 原生ID="73" 扩展属性数据="SQAAAA=="/></窗口>"#
                .as_bytes();
        assert!(
            failure(source, set("B", "扩展属性数据", "")).contains("opaque_attribute_immutable")
        );
        let copied = r#"<按钮 名称="copy" 原生ID="73" 扩展属性数据="SQAAAA=="/>"#;
        assert!(failure(source, insert("W", copied)).contains("opaque_insert_requires_codec"));
        let renamed = edit(source, &[set("B", "标题", "updated")]).unwrap();
        assert!(std::str::from_utf8(&renamed.bytes)
            .unwrap()
            .contains(r#"原生ID="73" 扩展属性数据="SQAAAA==""#));
        assert_eq!(
            source,
            r#"<窗口 名称="W"><按钮 名称="B" 原生ID="73" 扩展属性数据="SQAAAA=="/></窗口>"#
                .as_bytes()
        );
    }

    #[test]
    fn rejects_malformed_or_non_utf8_source_without_rewriting_it() {
        for source in [
            "",
            r#"<窗口 名称="W">"#,
            r#"<窗口 名称="W"><按钮 名称="A"></窗口>"#,
            r#"<窗口 名称="W"/><窗口 名称="X"/>"#,
            r#"<窗口 名称="W" 名称="X"/>"#,
            r#"<窗口 名称="&unknown;"/>"#,
            r#"<窗口 名称="W" 标题="a < b"/>"#,
            r#"<!DOCTYPE 窗口><窗口 名称="W"/>"#,
            r#"<窗口/ >"#,
            r#"<NotWindow 名称="W"/>"#,
            r#"<?xml version="1.0" encoding="GBK"?><窗口 名称="W"/>"#,
            r#"<窗口 名称="W" 标题="&#0;"/>"#,
            r#"<窗口 名称="W"/>&amp;"#,
            r#"<窗口 名称="W"><!--bad--comment--></窗口>"#,
        ] {
            assert!(
                inspect(source.as_bytes(), None, 0, 1).is_err(),
                "accepted malformed input: {source}"
            );
        }
        assert!(inspect(&[0xff, 0xfe, 0x3c, 0], None, 0, 1)
            .err()
            .unwrap()
            .contains("unsupported_encoding"));
        assert!(inspect(b"<a>\0</a>", None, 0, 1).is_err());
    }

    #[test]
    fn insertion_accepts_only_small_double_quoted_control_subtrees() {
        let source = r#"<窗口 名称="W"/>"#.as_bytes();
        for xml in [
            r#"<按钮 名称='B'/>"#,
            r#"<按钮 名称="B"><!--comment--></按钮>"#,
            r#"<按钮 名称="B"><![CDATA[ ]]></按钮>"#,
            r#"<按钮 名称="B">text</按钮>"#,
            r#"<按钮 名称="B"><?pi value?></按钮>"#,
            r#"<!DOCTYPE 按钮><按钮 名称="B"/>"#,
            r#"<按钮 名称="B"/><标签 名称="C"/>"#,
            r#"<窗口 名称="B"/>"#,
            r#"<参数 名称="B"/>"#,
            r#"<按钮.事件 名称="B"/>"#,
            r#"<按钮/>"#,
            r#"<按钮 名称="B"><按钮.事件定义/></按钮>"#,
            r#"<按钮 名称="B"><按钮.事件><标签 名称="fake"/></按钮.事件></按钮>"#,
        ] {
            assert!(
                edit(source, &[insert("W", xml)]).is_err(),
                "accepted invalid fragment: {xml}"
            );
        }
        let huge = format!(
            r#"<按钮 名称="B" 标题="{}"/>"#,
            "x".repeat(MAX_INSERT_BYTES)
        );
        assert!(failure(source, insert("W", &huge)).contains("64_kib"));
        assert!(edit(
            source,
            &[insert("W", r#"<按钮 名称="B"/><标签 名称="B"/>"#)]
        )
        .is_err());
        let with_child = r#"<窗口 名称="W"><按钮 名称="B"/></窗口>"#.as_bytes();
        assert!(failure(with_child, insert("W", r#"<标签 名称="B"/>"#))
            .contains("duplicate_control_name"));
    }

    #[test]
    fn reparses_each_operation_and_returns_no_partial_outcome() {
        let source = r#"<窗口 名称="W"><按钮 名称="A" 原生ID="7"/></窗口>"#
            .as_bytes()
            .to_vec();
        let copy = source.clone();
        let result = edit(
            &source,
            &[
                set("A", "名称", "Renamed"),
                set("Renamed", "宽度", "91"),
                delete("Renamed"),
            ],
        )
        .unwrap();
        assert_eq!(result.bytes, r#"<窗口 名称="W"></窗口>"#.as_bytes());
        assert_eq!(result.changes["operation_count"], 3);
        let error = edit(&source, &[set("A", "名称", "Renamed"), delete("A")])
            .err()
            .unwrap();
        assert!(error.starts_with("operation_2:selector_not_found"));
        assert_eq!(source, copy);
        assert!(edit(&source, &[]).is_err());
        let too_many: Vec<_> = (0..51).map(|_| set("A", "标题", "x")).collect();
        assert!(edit(&source, &too_many).is_err());
    }

    #[test]
    fn moves_siblings_in_both_directions_preserving_their_original_lines() {
        let source = "<窗口 名称=\"W\">\r\n  <按钮 名称=\"A\"/>\n\t<按钮 名称=\"B\"/>\r\n <按钮 名称=\"C\"/>\r  <按钮 名称=\"D\"/>\n</窗口>";
        let backwards = Operation::Move {
            target: named("D"),
            before: Some(named("A")),
            after: None,
        };
        let forwards = Operation::Move {
            target: named("D"),
            before: None,
            after: Some(named("C")),
        };
        let first = edit(source.as_bytes(), &[backwards]).unwrap();
        assert_eq!(names(&first.bytes), ["W", "D", "A", "B", "C"]);
        assert_eq!(
            edit(&first.bytes, &[forwards]).unwrap().bytes,
            source.as_bytes()
        );
        let before_forward = Operation::Move {
            target: named("A"),
            before: Some(named("D")),
            after: None,
        };
        let after_backward = Operation::Move {
            target: named("D"),
            before: None,
            after: Some(named("A")),
        };
        assert_eq!(
            names(&edit(source.as_bytes(), &[before_forward]).unwrap().bytes),
            ["W", "B", "C", "A", "D"]
        );
        assert_eq!(
            names(&edit(source.as_bytes(), &[after_backward]).unwrap().bytes),
            ["W", "A", "D", "B", "C"]
        );
    }

    #[test]
    fn moves_and_insert_anchors_cannot_cross_parent_or_page_boundaries() {
        let source = concat!(
            r#"<窗口 名称="W"><选择夹 名称="tabs"><选择夹.子夹 名称="P1"><按钮 名称="A"/></选择夹.子夹>"#,
            r#"<选择夹.子夹 名称="P2"><按钮 名称="B"/></选择夹.子夹></选择夹></窗口>"#).as_bytes();
        assert!(failure(
            source,
            Operation::Move {
                target: named("A"),
                before: Some(named("B")),
                after: None
            }
        )
        .contains("same_parent"));
        assert!(failure(
            source,
            Operation::Move {
                target: named("A"),
                before: None,
                after: None
            }
        )
        .contains("exactly_one"));
        assert!(failure(
            source,
            Operation::Move {
                target: named("A"),
                before: Some(named("B")),
                after: Some(named("B"))
            }
        )
        .contains("exactly_one"));
        assert!(failure(
            source,
            Operation::Move {
                target: named("A"),
                before: Some(named("A")),
                after: None
            }
        )
        .contains("is_target"));
        assert!(failure(
            source,
            Operation::Insert {
                parent: named("tabs"),
                before: Some(named("B")),
                after: None,
                xml: r#"<按钮 名称="C"/>"#.into()
            }
        )
        .contains("direct_child"));
        assert!(failure(source, delete("P1")).contains("not_found"));
        let metadata = r#"<窗口 名称="W"><属性 名称="metadata"><按钮 名称="fake"/></属性><TabPage 名称="page"><按钮 名称="real"/></TabPage></窗口>"#.as_bytes();
        assert_eq!(names(metadata), ["W", "real"]);
        assert!(failure(metadata, delete("metadata")).contains("not_found"));
        assert!(failure(metadata, delete("page")).contains("not_found"));
        let ordinary =
            r#"<窗口 名称="W"><分组框 名称="G"><按钮 名称="B"/></分组框></窗口>"#.as_bytes();
        let result = edit(
            ordinary,
            &[Operation::Insert {
                parent: named("G"),
                before: Some(named("B")),
                after: None,
                xml: r#"<按钮 名称="C"/>"#.into(),
            }],
        )
        .unwrap();
        assert_eq!(names(&result.bytes), ["W", "G", "C", "B"]);
        assert_eq!(
            inspect(&result.bytes, Some(&named("C")), 0, 1).unwrap()["nodes"][0]["parent"],
            "G"
        );
    }

    #[test]
    fn opaque_references_block_delete_and_rename_by_id_or_utf16_name() {
        for payload in [
            STANDARD.encode(0x1234_5678i32.to_le_bytes()),
            STANDARD.encode(
                "Button"
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>(),
            ),
        ] {
            let source = format!(
                r#"<窗口 名称="W" 扩展属性数据="{payload}"><按钮 名称="Button" 原生ID="305419896"/></窗口>"#
            );
            assert!(failure(source.as_bytes(), delete("Button")).contains("opaque_reference"));
            assert!(
                failure(source.as_bytes(), set("Button", "名称", "NewButton"))
                    .contains("opaque_reference")
            );
            assert!(edit(source.as_bytes(), &[set("Button", "左边", "10")]).is_ok());
        }
        let payload = STANDARD.encode(0x1234_5678i32.to_le_bytes());
        let source = format!(
            r#"<窗口 名称="W" 扩展属性数据="{payload}"><分组框 名称="G"><按钮 名称="B" 原生ID="305419896"/></分组框></窗口>"#
        );
        assert!(failure(source.as_bytes(), delete("G")).contains("opaque_reference"));
        let internal = format!(
            r#"<窗口 名称="W"><分组框 名称="G" 扩展属性数据="{payload}"><按钮 名称="B" 原生ID="305419896"/></分组框></窗口>"#
        );
        assert!(edit(internal.as_bytes(), &[delete("G")]).is_ok());
        let unreadable = r#"<窗口 名称="W" 扩展属性数据="not-base64!"><按钮 名称="B"/></窗口>"#;
        assert!(failure(unreadable.as_bytes(), delete("B")).contains("opaque_reference"));
    }

    #[test]
    fn inspect_paginates_subtrees_and_hashes_large_values_without_payloads() {
        let mut source = r#"<窗口 名称="W"><分组框 名称="G">"#.to_string();
        for index in 0..430 {
            source.push_str(&format!(
                r#"<按钮 名称="B{index}" 原生ID="{}" 标题="{}"/>"#,
                index + 100,
                "x".repeat(300)
            ));
        }
        source.push_str("</分组框></窗口>");
        let page = inspect(source.as_bytes(), Some(&named("G")), 200, 200).unwrap();
        assert_eq!(page["total"], 431);
        assert_eq!(page["nodes"].as_array().unwrap().len(), 200);
        assert_eq!(page["next_offset"], 400);
        assert_eq!(page["nodes"][0]["name"], "B199");
        assert_eq!(page["nodes"][0]["parent"], "G");
        assert_eq!(page["nodes"][0]["attributes"]["标题"]["length"], 300);
        assert!(!page.to_string().contains(&"x".repeat(300)));
        let last = inspect(source.as_bytes(), Some(&named("G")), 400, 200).unwrap();
        assert_eq!(last["nodes"].as_array().unwrap().len(), 31);
        assert_eq!(last["next_offset"], Value::Null);
        assert_eq!(
            inspect(source.as_bytes(), None, usize::MAX, 1).unwrap()["nodes"],
            json!([])
        );
        for limit in [0, 201, usize::MAX] {
            assert!(inspect(source.as_bytes(), None, 0, limit).is_err());
        }
    }

    #[test]
    fn event_output_is_bounded_and_reports_omissions() {
        let mut source = r#"<窗口 名称="W">"#.to_string();
        for index in 0..250 {
            source.push_str(&format!(r#"<窗口.事件 名称="e{index}" 处理器="C::f"/>"#));
        }
        source.push_str("</窗口>");
        let page = inspect(source.as_bytes(), None, 0, 1).unwrap();
        assert_eq!(page["nodes"][0]["events"].as_array().unwrap().len(), 200);
        assert_eq!(page["nodes"][0]["event_count"], 250);
        assert_eq!(page["nodes"][0]["omitted_event_count"], 50);
    }

    #[test]
    fn serialized_operations_and_selectors_reject_unknown_fields() {
        let valid = json!({"op":"set_attributes","target":{"name":"A","native_id":7},"attributes":{"左边":"10"}});
        let operation: Operation = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(serde_json::to_value(operation).unwrap(), valid);
        for invalid in [
            json!({"op":"delete","target":{"name":"A"},"extra":true}),
            json!({"op":"delete","target":{"name":"A","extra":true}}),
            json!({"op":"replace","target":{"name":"A"}}),
        ] {
            assert!(serde_json::from_value::<Operation>(invalid).is_err());
        }
    }
}
