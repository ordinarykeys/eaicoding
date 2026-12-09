//! Lexical references only; no support-library types, overloads or dynamic dispatch resolution.
use std::collections::BTreeSet;

pub const CALLS_NOTE: &str =
    "词法调用候选（已忽略注释与字符串）；未解析类型、重载、回调及动态派发，不是完整类型调用图。";

pub fn code_only(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut result = String::new();
    let mut quote = None;
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if let Some(end) = quote {
            result.push(' ');
            if end == '"' && ch == '\\' && index + 1 < chars.len() {
                result.push(' ');
                index += 2;
                continue;
            }
            if ch == end {
                if end == '"' && chars.get(index + 1) == Some(&end) {
                    result.push(' ');
                    index += 2;
                    continue;
                }
                quote = None;
            }
        } else if matches!(ch, '\'' | '’' | '‘')
            || (ch == '/' && chars.get(index + 1) == Some(&'/'))
        {
            break;
        } else if ch == '"' || ch == '“' {
            quote = Some(if ch == '“' { '”' } else { '"' });
            result.push(' ');
        } else {
            result.push(ch);
        }
        index += 1;
    }
    result
}

fn identifier_start(ch: char) -> bool {
    ch == '_' || ch.is_alphabetic()
}
fn identifier_char(ch: char) -> bool {
    identifier_start(ch) || ch.is_numeric()
}

pub fn collect_calls(line: &str, calls: &mut Vec<String>) {
    let clean = code_only(line);
    let chars: Vec<char> = clean.chars().collect();
    let mut seen: BTreeSet<String> = calls.iter().cloned().collect();
    for (index, ch) in chars.iter().enumerate() {
        if !matches!(ch, '(' | '（') {
            continue;
        }
        let mut end = index;
        while end > 0 && chars[end - 1].is_whitespace() {
            end -= 1;
        }
        let mut start = end;
        while start > 0 && (identifier_char(chars[start - 1]) || chars[start - 1] == '.') {
            start -= 1;
        }
        if start == end || !identifier_start(chars[start]) {
            continue;
        }
        let candidate: String = chars[start..end].iter().collect();
        if candidate
            .split('.')
            .any(|part| part.is_empty() || !part.chars().next().is_some_and(identifier_start))
        {
            continue;
        }
        if matches!(
            candidate.as_str(),
            "if" | "for"
                | "while"
                | "switch"
                | "如果"
                | "如果真"
                | "判断"
                | "循环判断首"
                | "循环判断尾"
                | "计次循环首"
                | "变量循环首"
        ) {
            continue;
        }
        if seen.insert(candidate.clone()) {
            calls.push(candidate);
        }
    }
}

/// Preserve quoted commas and compound literals as part of their original field.
pub fn split_fields(text: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut quote = None;
    let mut depth = 0usize;
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if let Some(end) = quote {
            current.push(ch);
            if end == '"' && ch == '\\' && index + 1 < chars.len() {
                index += 1;
                current.push(chars[index]);
            } else if ch == end {
                if end == '"' && chars.get(index + 1) == Some(&end) {
                    index += 1;
                    current.push(end);
                } else {
                    quote = None;
                }
            }
        } else {
            match ch {
                '"' => {
                    quote = Some('"');
                    current.push(ch);
                }
                '“' => {
                    quote = Some('”');
                    current.push(ch);
                }
                '(' | '（' | '{' | '[' => {
                    depth += 1;
                    current.push(ch);
                }
                ')' | '）' | '}' | ']' => {
                    depth = depth.saturating_sub(1);
                    current.push(ch);
                }
                ',' | '，' if depth == 0 => {
                    fields.push(current.trim().to_string());
                    current.clear();
                }
                _ => current.push(ch),
            }
        }
        index += 1;
    }
    fields.push(current.trim().to_string());
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calls_ignore_comments_strings_and_collect_ascii_nested_fullwidth() {
        let mut calls = Vec::new();
        collect_calls(
            "外层(Foo(), 对象.Bar（Inner()）, \"Fake()\", “伪调用（）”) ' 注释调用()",
            &mut calls,
        );
        assert_eq!(calls, vec!["外层", "Foo", "对象.Bar", "Inner"]);
        collect_calls("// NoCall()", &mut calls);
        collect_calls("' NoCall()", &mut calls);
        collect_calls(".如果真 (Foo())", &mut calls);
        assert_eq!(calls, vec!["外层", "Foo", "对象.Bar", "Inner"]);
    }
    #[test]
    fn calls_keep_more_than_sixteen_and_handle_quoted_comment_markers() {
        let mut calls = Vec::new();
        for index in 0..32 {
            collect_calls(&format!("Call{}()", index), &mut calls);
        }
        collect_calls("Log (\"https://x/Fake()\") // Skip()", &mut calls);
        assert_eq!(calls.len(), 33);
        assert_eq!(calls.last().unwrap(), "Log");
    }
    #[test]
    fn declaration_fields_preserve_quoted_arrays_and_empty_cells() {
        assert_eq!(
            split_fields("矩阵, 小数型, , \"4,4\", “备注，带逗号”"),
            vec!["矩阵", "小数型", "", "\"4,4\"", "“备注，带逗号”"]
        );
        assert_eq!(
            split_fields("列表，{1, 2}，公开"),
            vec!["列表", "{1, 2}", "公开"]
        );
    }
}
