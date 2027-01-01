use super::EclDiagnostic;

#[derive(Clone, Copy)]
struct SeverityMarker {
    text: &'static str,
    value: &'static str,
}

const SEVERITY_MARKERS: [SeverityMarker; 6] = [
    SeverityMarker {
        text: "错误",
        value: "error",
    },
    SeverityMarker {
        text: "警告",
        value: "warning",
    },
    SeverityMarker {
        text: "Error",
        value: "error",
    },
    SeverityMarker {
        text: "Warning",
        value: "warning",
    },
    SeverityMarker {
        text: "信息",
        value: "info",
    },
    SeverityMarker {
        text: "Info",
        value: "info",
    },
];

fn diagnostic_marker(line: &str) -> Option<(usize, SeverityMarker)> {
    SEVERITY_MARKERS
        .into_iter()
        .filter_map(|marker| {
            line.match_indices(marker.text)
                .find(|(index, _)| {
                    let after = &line[index + marker.text.len()..];
                    let before = line[..*index].chars().next_back();
                    matches!(
                        after.chars().next(),
                        Some('(' | '（' | ':' | '：' | ' ' | '\t')
                    ) && before.is_none_or(|character| {
                        character.is_whitespace() || matches!(character, ':' | '：' | '|')
                    })
                })
                .map(|(index, _)| (index, marker))
        })
        .min_by_key(|(index, _)| *index)
}

fn strip_context_fields(message: &str) -> String {
    let Some((message, context)) = message.split_once(" | ") else {
        return message.to_string();
    };
    let context = context.trim_start();
    if [
        "程序集",
        "子程序",
        "过程",
        "文件",
        "行号",
        "列号",
        "assembly",
        "subprogram",
        "file",
        "line",
        "column",
    ]
    .iter()
    .any(|label| context.starts_with(label))
    {
        message.trim_end().to_string()
    } else {
        message.to_string()
    }
}

fn parse_code_and_message(mut detail: &str) -> (Option<String>, String) {
    detail = detail.trim_start();
    let opening = detail.chars().next();
    if !matches!(opening, Some('(' | '（')) {
        return (None, strip_diagnostic_separator(detail));
    }

    let closing = if opening == Some('(') { ')' } else { '）' };
    let Some(end) = detail.find(closing) else {
        return (None, strip_diagnostic_separator(detail));
    };
    let code = detail[opening.unwrap().len_utf8()..end].trim();
    if code.is_empty() || !code.chars().all(|character| character.is_ascii_digit()) {
        return (None, strip_diagnostic_separator(detail));
    }

    let message = strip_diagnostic_separator(&detail[end + closing.len_utf8()..]);
    (Some(code.to_string()), message)
}

fn strip_diagnostic_separator(detail: &str) -> String {
    detail
        .trim_start_matches(|character: char| {
            character.is_whitespace() || matches!(character, ':' | '：' | '-' | '—')
        })
        .trim()
        .to_string()
}

fn parse_positive_integer(value: &str) -> Option<usize> {
    let number = value.trim().parse::<usize>().ok()?;
    (number > 0).then_some(number)
}

fn parse_location_prefix(prefix: &str) -> Option<(String, usize, Option<usize>)> {
    let prefix = prefix.trim().trim_end_matches(':').trim_end_matches('：');
    let open = prefix.rfind('(').or_else(|| prefix.rfind('（'))?;
    let opening = prefix[open..].chars().next()?;
    let closing = if opening == '(' { ')' } else { '）' };
    if !prefix[open..].ends_with(closing) {
        return None;
    }

    let coordinates = &prefix[open + opening.len_utf8()..prefix.len() - closing.len_utf8()];
    let mut parts = coordinates.split(',');
    let line = parse_positive_integer(parts.next()?)?;
    let column = parts.next().and_then(parse_positive_integer);
    if parts.next().is_some() {
        return None;
    }

    let file = prefix[..open].trim();
    if file.is_empty() {
        return None;
    }
    Some((file.to_string(), line, column))
}

fn explicit_field(line: &str, names: &[&str]) -> Option<String> {
    let (start, name_len) = names
        .iter()
        .filter_map(|name| {
            let lowercase = line.to_ascii_lowercase();
            let needle = name.to_ascii_lowercase();
            lowercase.find(&needle).and_then(|index| {
                let before = line[..index].chars().next_back();
                let after = line[index + needle.len()..].chars().next();
                let field_boundary = before.is_none_or(|character| {
                    character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝' | '|')
                });
                let has_separator = matches!(after, Some(':' | '：' | '=' | '＝'));
                (field_boundary && has_separator).then_some((index, needle.len()))
            })
        })
        .min_by_key(|(index, _)| *index)?;
    let value = line[start + name_len..]
        .trim_start_matches(|character: char| {
            character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝')
        })
        .split(['|', ';', '；'])
        .next()?
        .trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn parse_explicit_line(line: &str) -> Option<usize> {
    let value = if let Some((_, value)) = line.split_once("行号") {
        value
    } else {
        let lowercase = line.to_ascii_lowercase();
        let index = ["line:", "line="]
            .iter()
            .filter_map(|field| lowercase.find(field))
            .min()?;
        if !line[..index].chars().next_back().is_none_or(|character| {
            character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝' | '|')
        }) {
            return None;
        }
        &line[index + "line".len()..]
    };
    let digits: String = value
        .trim_start_matches(|character: char| {
            character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝')
        })
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    parse_positive_integer(&digits)
}

fn parse_explicit_column(line: &str) -> Option<usize> {
    let value = if let Some((_, value)) = line.split_once("列号") {
        value
    } else {
        let lowercase = line.to_ascii_lowercase();
        let index = ["column:", "column="]
            .iter()
            .filter_map(|field| lowercase.find(field))
            .min()?;
        if !line[..index].chars().next_back().is_none_or(|character| {
            character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝' | '|')
        }) {
            return None;
        }
        &line[index + "column".len()..]
    };
    let digits: String = value
        .trim_start_matches(|character: char| {
            character.is_whitespace() || matches!(character, ':' | '：' | '=' | '＝')
        })
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    parse_positive_integer(&digits)
}

fn parse_line(line: &str) -> Option<EclDiagnostic> {
    let raw = line.trim();
    if raw.is_empty() {
        return None;
    }
    let (marker_index, marker) = diagnostic_marker(raw)?;
    let marker_end = marker_index + marker.text.len();
    let (code, message) = parse_code_and_message(&raw[marker_end..]);
    let message = strip_context_fields(&message);
    if message.is_empty() {
        return None;
    }

    let (file, line_number, column) = parse_location_prefix(&raw[..marker_index])
        .map(|(file, line, column)| (Some(file), Some(line), column))
        .unwrap_or_else(|| {
            (
                explicit_field(raw, &["文件", "file"]),
                parse_explicit_line(raw),
                parse_explicit_column(raw),
            )
        });

    Some(EclDiagnostic {
        severity: marker.value.to_string(),
        message,
        raw: raw.to_string(),
        file,
        line: line_number,
        column,
        assembly: explicit_field(raw, &["程序集", "assembly"]),
        subprogram: explicit_field(raw, &["子程序", "过程", "subprogram"]),
        code,
    })
}

pub(super) fn parse(stdout: &str, stderr: &str) -> Vec<EclDiagnostic> {
    let mut diagnostics = Vec::new();
    for line in stdout.lines().chain(stderr.lines()) {
        if let Some(diagnostic) = parse_line(line) {
            diagnostics.push(diagnostic);
        }
    }
    diagnostics
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn parses_the_observed_ecl_error_and_preserves_its_compiler_coordinates() {
        let stdout =
            "\r\n错误(37): 找不到指定的命令／子程序／Dll命令调用名称“不存在的测试命令”。\r\n";
        let diagnostics = parse(stdout, "");

        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].severity, "error");
        assert_eq!(diagnostics[0].code.as_deref(), Some("37"));
        assert_eq!(
            diagnostics[0].message,
            "找不到指定的命令／子程序／Dll命令调用名称“不存在的测试命令”。"
        );
        assert_eq!(diagnostics[0].raw, stdout.trim());
        assert_eq!(diagnostics[0].file, None);
        assert_eq!(diagnostics[0].line, None);
        assert_eq!(diagnostics[0].column, None);
    }

    #[test]
    fn parses_explicit_source_location_and_compiler_context_without_guessing() {
        let output = "D:/project/src/main.e(12,3): 错误（10031）: 变量指定格式错误 | 程序集: 启动窗口 | 子程序: _按钮1_被单击\n";
        let diagnostics = parse(output, "");

        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].severity, "error");
        assert_eq!(diagnostics[0].code.as_deref(), Some("10031"));
        assert_eq!(
            diagnostics[0].file.as_deref(),
            Some("D:/project/src/main.e")
        );
        assert_eq!(diagnostics[0].line, Some(12));
        assert_eq!(diagnostics[0].column, Some(3));
        assert_eq!(diagnostics[0].assembly.as_deref(), Some("启动窗口"));
        assert_eq!(diagnostics[0].subprogram.as_deref(), Some("_按钮1_被单击"));
        assert_eq!(diagnostics[0].message, "变量指定格式错误");
    }

    #[test]
    fn reads_severity_and_explicit_file_fields_from_stderr() {
        let diagnostics = parse("", "警告(12): 使用了未初始化变量\n文件: D:/project/module.e | 行号: 7 | 列号: 2 | Warning: deprecated API");

        assert_eq!(diagnostics.len(), 2);
        assert_eq!(diagnostics[0].severity, "warning");
        assert_eq!(diagnostics[0].code.as_deref(), Some("12"));
        assert_eq!(diagnostics[1].severity, "warning");
        assert_eq!(diagnostics[1].file.as_deref(), Some("D:/project/module.e"));
        assert_eq!(diagnostics[1].line, Some(7));
        assert_eq!(diagnostics[1].column, Some(2));
        assert_eq!(diagnostics[1].message, "deprecated API");
    }

    #[test]
    fn preserves_ascii_quoted_compiler_text_and_does_not_read_words_as_coordinates() {
        let output = "错误(37): 找不到命令 \"missing_command\" online 42\n";
        let diagnostics = parse(output, "");

        assert_eq!(diagnostics.len(), 1);
        assert_eq!(
            diagnostics[0].message,
            "找不到命令 \"missing_command\" online 42"
        );
        assert_eq!(diagnostics[0].line, None);
        assert_eq!(diagnostics[0].column, None);
    }

    #[test]
    fn ignores_normal_progress_and_empty_diagnostic_headers() {
        let diagnostics = parse(
            "正在启动易语言...\n正在编译现行程序\n错误(37):\n",
            "exit code -5",
        );

        assert!(diagnostics.is_empty());
    }

    #[test]
    fn keeps_older_compile_results_deserializable_and_omits_missing_coordinates() {
        let older_result = r#"{"success":false,"stdout":"","stderr":"","output_path":null}"#;
        let result: super::super::CompileResult =
            serde_json::from_str(older_result).expect("decode old compile result");
        assert!(result.diagnostics.is_empty());

        let diagnostic = parse("错误(37): missing command", "")
            .pop()
            .expect("parse compiler error");
        let serialized = serde_json::to_value(diagnostic).expect("serialize diagnostic");
        assert!(serialized.get("file").is_none());
        assert!(serialized.get("line").is_none());
        assert!(serialized.get("column").is_none());
    }
}
