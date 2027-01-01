//! 上传只传入解析器进程和内存，不留原始文件。Linux 解析进程独立限制内存、CPU 及输出。
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::{Cursor, Read};

const TEXT_LIMIT: usize = 8 * 1024 * 1024;
const MAX_REPLY: usize = 18 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    kind: String,
    content: String,
}

fn unsupported() -> ApiError {
    ApiError::bad("支持 DOCX、XLSX、XLSM、CSV、TSV、TXT、Markdown 和文字层 PDF。")
}
fn too_large() -> ApiError {
    ApiError::bad("文件过大。Office 和 PDF 最多 40 MiB，文本及表格文本最多 8 MiB，请按章节拆分。")
}

pub(super) fn parse(input: Value) -> Result<Value> {
    let Upload { kind, content } = read(input)?;
    if !matches!(
        kind.as_str(),
        "txt"
            | "text"
            | "csv"
            | "tsv"
            | "docx"
            | "pdf"
            | "xlsx"
            | "xlsm"
            | "md"
            | "markdown"
            | "paste"
    ) {
        return Err(unsupported());
    }
    let bytes = if kind == "paste" {
        content.into_bytes()
    } else {
        if content.len() > BANK_LIMIT.div_ceil(3) * 4 {
            return Err(too_large());
        }
        STANDARD
            .decode(content.as_bytes())
            .map_err(|_| ApiError::bad("未能读取完整文件，请重新选择。"))?
    };
    if bytes.is_empty() {
        return Err(ApiError::bad("请先选择文件或粘贴题目。"));
    }
    if bytes.len() > BANK_LIMIT
        || (!matches!(kind.as_str(), "docx" | "xlsx" | "xlsm" | "pdf") && bytes.len() > TEXT_LIMIT)
    {
        return Err(too_large());
    }
    #[cfg(target_os = "linux")]
    {
        isolated(&kind, bytes)
    }
    #[cfg(not(target_os = "linux"))]
    {
        decode(&kind, bytes)
    }
}

#[cfg(target_os = "linux")]
fn isolated(kind: &str, bytes: Vec<u8>) -> Result<Value> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let fail = || ApiError::bad("解析未完成。请检查文件是否损坏、加密或内容过大，拆分后重试。");
    let exe = std::env::current_exe().map_err(|_| fail())?;
    let mut child = Command::new("/usr/bin/prlimit")
        .args(["--as=209715200", "--cpu=22", "--core=0", "--"])
        .arg(exe)
        .arg("studio-parse-file")
        .arg(kind)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| fail())?;
    let wrote = child
        .stdin
        .take()
        .is_some_and(|mut s| s.write_all(&bytes).is_ok());
    drop(bytes);
    let out = child.wait_with_output().map_err(|_| fail())?;
    if !wrote || !out.status.success() || out.stdout.len() > MAX_REPLY {
        return Err(fail());
    }
    let response: Value = serde_json::from_slice(&out.stdout).map_err(|_| fail())?;
    if let Some(e) = response.get("error").and_then(Value::as_str) {
        return Err(ApiError::bad(e));
    }
    if !response["sheet"]["questions"].is_array() {
        return Err(fail());
    }
    Ok(response)
}

pub(super) fn run_parser() {
    let parse = || -> Result<Value> {
        let kind = std::env::args().nth(2).ok_or_else(unsupported)?;
        let mut bytes = Vec::new();
        std::io::stdin()
            .take(BANK_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| broken())?;
        if bytes.len() > BANK_LIMIT {
            return Err(too_large());
        }
        decode(&kind, bytes)
    };
    let output = match parse() {
        Ok(v) => v,
        Err(e) => json!({"error":e.message.chars().take(300).collect::<String>()}),
    };
    if let Ok(serialized) = serde_json::to_vec(&output) {
        if serialized.len() <= MAX_REPLY {
            use std::io::Write;
            let _ = std::io::stdout().write_all(&serialized);
            return;
        }
    }
    print!("{}", json!({"error":oversized().message}));
}

fn check_archive(bytes: &[u8], kind: &str) -> Result<()> {
    let error = || ApiError::bad("Office 文件格式无效，请确认扩展名或重新另存为 DOCX、XLSX。");
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| error())?;
    if zip.len() > 4096 {
        return Err(too_large());
    }
    let file = if kind == "docx" {
        "word/document.xml"
    } else {
        "xl/workbook.xml"
    };
    if zip.by_name(file).is_err() {
        return Err(error());
    }
    let mut xml_bytes = 0;
    for i in 0..zip.len() {
        let part = zip.by_index(i).map_err(|_| error())?;
        let name = part.name().map_err(|_| error())?;
        if name.ends_with(".xml") || name.ends_with(".rels") {
            if part.size() > 24 * 1024 * 1024 {
                return Err(ApiError::bad(
                    "Office 文件解压后的单个工作表或正文超过 24 MiB，请分章节导入。",
                ));
            }
            xml_bytes += part.size();
            if xml_bytes > 40 * 1024 * 1024 {
                return Err(ApiError::bad(
                    "Office 文件解压后的内容超过 40 MiB，请先拆分。",
                ));
            }
        }
    }
    Ok(())
}

fn text(raw: &str, fmt: Option<&str>) -> Result<Vec<import::ParsedRow>> {
    if raw.trim().is_empty() {
        return Err(ApiError::bad(
            "文件没有可读取的文字，扫描件请先转为可编辑文档。",
        ));
    }
    if raw.len() > TEXT_LIMIT || raw.lines().take(200001).count() > 200000 {
        return Err(too_large());
    }
    if raw.contains('\0') {
        return Err(ApiError::bad("请另存为 UTF-8 文本或 Excel 工作簿后导入。"));
    }
    import::parse_content(raw, fmt).map_err(ApiError::bad)
}
fn decode(kind: &str, bytes: Vec<u8>) -> Result<Value> {
    if matches!(kind, "docx" | "xlsx" | "xlsm") {
        check_archive(&bytes, kind)?
    }
    let rows = match kind {
        "docx" => text(
            &crate::extract::docx_text(&bytes).map_err(ApiError::bad)?,
            None,
        )?,
        "pdf" => text(
            &crate::extract::pdf_text(&bytes).map_err(ApiError::bad)?.0,
            None,
        )?,
        "xlsx" | "xlsm" => import::parse_xlsx(&bytes).map_err(ApiError::bad)?,
        "csv" | "tsv" | "text" | "txt" | "md" | "markdown" | "paste" => {
            let src = std::str::from_utf8(&bytes).map_err(|_| {
                ApiError::bad("无法按 UTF-8 读取，请将文件另存为 UTF-8 或 XLSX 后再试。")
            })?;
            text(src, matches!(kind, "csv" | "tsv").then_some("csv"))?
        }
        _ => return Err(unsupported()),
    };
    drop(bytes);
    if rows.is_empty() {
        return Err(ApiError::bad("未提取到题目，请按示例检查表头或题号。"));
    }
    if rows.len() > cloud::MAX_CLOUD_QUESTIONS {
        return Err(oversized());
    }
    let mut sheet = Sheet::default();
    for r in rows {
        let (passage, stem) = english::split(&r.qtype, &r.stem);
        let q = AiQuestion {
            qtype: if r.qtype.is_empty() {
                r.raw_type
            } else {
                r.qtype
            },
            stem: stem.into(),
            passage: passage.into(),
            options: r.options,
            answer: if r.answer.is_empty() {
                r.raw_answer
            } else {
                r.answer
            },
            explanation: r.explanation,
            chapter: r.chapter,
            knowledge: r.knowledge,
            difficulty: Some(r.difficulty),
            tags: r.tags,
            source: r.source,
        };
        sheet.questions.push(q);
        sheet.lines.push(Some(r.row));
    }
    sheet.prepare()?;
    sheet.encoded()?;
    let report = quality::check(&sheet.questions)?;
    Ok(json!({"sheet":sheet,"report":report,"format":kind}))
}
