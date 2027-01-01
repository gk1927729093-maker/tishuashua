//! 用现场构造的文件验证位置、进度和取消，不依赖真实试卷。
use super::*;
use crate::{extract, parse_progress::Jobs};
use std::io::{Cursor, Write};

#[test]
fn numbered_text_keeps_the_original_index_and_old_json_shape() {
    let text="一、判断题\n第007题 天空是蓝色。\n答案：对\n（9）这是一道判断题。\n答案：错\n① 圈号题。\n答案：对";
    let rows = parse_content(text, Some("text")).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| r.original_no.as_str())
            .collect::<Vec<_>>(),
        ["007", "9", "①"]
    );
    assert_eq!(rows[1].location, "第 4 行");
    assert_eq!(rows[2].row, 6);
    let v = serde_json::to_value(ParsedRow::default()).unwrap();
    assert!(v.get("original_no").is_none() && v.get("location").is_none());
    let old: ParsedRow = serde_json::from_value(v).unwrap();
    assert!(old.original_no.is_empty() && old.location.is_empty());
}

#[test]
fn csv_tracks_physical_lines_without_changing_textbook_metadata() {
    let text="题号,题型,题干,答案,教材页码\r\n004,填空,\"第一行\r\n第二行的____\",甲,12\r\n008,判断,第二题,对,15";
    let rows = parse_content(text, None).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].original_no, "004");
    assert_eq!(rows[0].location, "第 2 至 3 行");
    assert_eq!(rows[1].row, 4);
    assert_eq!(rows[1].source, "教材页码 15 · 原题号 008");
    assert_eq!(rows[1].location, "第 4 行");
    assert!(rows.iter().all(ParsedRow::is_importable));
}

#[test]
fn earlier_rows_are_reported_before_a_later_csv_failure_and_cancel_stops_parsing() {
    let jobs = Jobs::default();
    let name = "c".repeat(32);
    let job = jobs.start(7, &name).unwrap();
    job.run(|| {
        let result = parse_content(
            "题型,题干,答案\n判断,已解析的第一题,对\n填空,\"未闭合",
            Some("csv"),
        );
        assert!(result.is_err());
        let status = jobs.status(7, &name).unwrap();
        assert_eq!(status["parsed"], 1);
        assert_eq!(status["samples"][0]["stem"], "已解析的第一题");
        assert_eq!(status["samples"][0]["location"], "第 2 行");
        jobs.cancel(7, name.clone()).unwrap();
        assert!(parse_content(SAMPLE_TEXT, None).is_err());
        assert!(parse_content(SAMPLE_CSV, None).is_err());
        assert!(extract::located(&extract::tests::make_docx("<w:p/>"), "docx").is_err());
    });
    assert_eq!(parse_content(SAMPLE_TEXT, None).unwrap().len(), 10);
}

#[test]
fn word_paragraphs_and_table_rows_include_blank_positions() {
    let bytes = extract::tests::make_docx(
        r#"<w:p/><w:p><w:r><w:t>第12题 （判断）山是水。</w:t></w:r></w:p>
        <w:p><w:r><w:t>答案：错</w:t></w:r></w:p>"#,
    );
    let doc = extract::located(&bytes, "docx").unwrap();
    let rows = parse_document(&doc, None).unwrap();
    assert_eq!(rows[0].location, "Word 第 2 段");
    assert_eq!(rows[0].original_no, "12");
    let tr = |values: [&str; 3]| {
        format!(
            "<w:tr>{}</w:tr>",
            values
                .iter()
                .map(|v| format!("<w:tc><w:p><w:r><w:t>{v}</w:t></w:r></w:p></w:tc>"))
                .collect::<String>()
        )
    };
    let bytes = extract::tests::make_docx(&format!(
        "<w:tbl>{}<w:tr/>{}</w:tbl>",
        tr(["题型", "题干", "答案"]),
        tr(["判断", "此题来自表格", "对"])
    ));
    let doc = extract::located(&bytes, "docx").unwrap();
    let rows = parse_document(&doc, None).unwrap();
    assert_eq!(rows[0].location, "Word 表 1 第 3 行");
    assert_eq!(rows[0].answer, "对");
}

#[test]
fn excel_uses_physical_row_addresses_even_when_the_sheet_is_sparse() {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, body) in [
        (
            "[Content_Types].xml",
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
          <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#,
        ),
        (
            "_rels/.rels",
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        ),
        (
            "xl/workbook.xml",
            r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="合成练习" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
        ),
        (
            "xl/worksheets/sheet1.xml",
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="B3:E15"/><sheetData>
          <row r="3"><c r="B3" t="inlineStr"><is><t>原题号</t></is></c><c r="C3" t="inlineStr"><is><t>题型</t></is></c><c r="D3" t="inlineStr"><is><t>题干</t></is></c><c r="E3" t="inlineStr"><is><t>答案</t></is></c></row>
          <row r="15"><c r="B15"><v>27</v></c><c r="C15" t="inlineStr"><is><t>判断</t></is></c><c r="D15" t="inlineStr"><is><t>合成题目</t></is></c><c r="E15" t="b"><v>1</v></c></row>
          </sheetData></worksheet>"#,
        ),
    ] {
        zip.start_file(path, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(body.as_bytes()).unwrap();
    }
    let bytes = zip.finish().unwrap().into_inner();
    let rows = parse_xlsx(&bytes).unwrap();
    let mut originals = Originals::default();
    let preview = parse_xlsx_rows(&bytes, Some(&mut originals)).unwrap();
    assert_eq!(originals.get(0), Some("27\t判断\t合成题目\t对"));
    assert_eq!(preview[0].fingerprint, rows[0].fingerprint);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].original_no, "27");
    assert_eq!(rows[0].row, 15);
    assert_eq!(rows[0].location, "工作表「合成练习」第 15 行");
    assert_eq!(rows[0].answer, "对");
}

#[test]
fn pdf_blank_pages_do_not_shift_source_page_numbers() {
    let page = |stream| {
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents {stream} 0 R >>")
    };
    let stream = |text: &str| {
        let cmd = format!("BT /F1 12 Tf 72 690 Td ({text}) Tj ET");
        format!("<< /Length {} >>\nstream\n{cmd}\nendstream", cmd.len())
    };
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>".to_owned(),
        page(7),
        page(8),
        page(9),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
        stream("1. First item"),
        stream(""),
        stream("3. Another item"),
    ];
    let mut pdf = String::from("%PDF-1.4\n");
    let mut xref = String::from("xref\n0 10\n0000000000 65535 f \n");
    for (i, obj) in objects.iter().enumerate() {
        xref.push_str(&format!("{:010} 00000 n \n", pdf.len()));
        pdf.push_str(&format!("{} 0 obj\n{obj}\nendobj\n", i + 1));
    }
    pdf.push_str(&format!(
        "{xref}trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        pdf.len()
    ));
    let doc = extract::located(pdf.as_bytes(), "pdf").unwrap();
    let rows = parse_document(&doc, None).unwrap();
    assert_eq!(rows.len(), 2, "{}", doc.text);
    assert_eq!(rows[0].location, "PDF 第 1 页");
    assert_eq!(rows[1].location, "PDF 第 3 页");
    let mut originals = Originals::default();
    originals.document(&doc.text, &rows);
    assert!(originals.get(0).unwrap().contains("First item"));
    assert!(originals.get(1).unwrap().contains("Another item"));
    assert!(!originals.get(0).unwrap().contains("Another item"));
}

#[test]
fn duplicate_keys_are_reported_without_rewriting_the_answer() {
    let rows = parse_content(
        "题号,题干,题型,选项A,选项A,选项B,答案\n1,选哪个,单选,白,红,黑,B",
        Some("csv"),
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, "warn");
    assert_eq!(rows[0].answer, "B");
    assert!(rows[0]
        .warnings
        .iter()
        .any(|s| s.contains("选项编号 A 重复")));
}
