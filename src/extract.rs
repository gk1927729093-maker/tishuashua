//! 文档文本抽取：Word(.docx) 与 PDF（文字层）
//!
//! - .docx：docx 本质是 zip，正文在 word/document.xml。这里用手写的小型 XML 扫描器
//!   按文档顺序抽取段落与表格（表格一行转成制表符分隔的一行，可直接被表格解析器识别）。
//! - .pdf：用 pdf-extract 抽取文字层；扫描件/图片型 PDF 抽不到文字，会返回空文本。

use std::io::{Cursor, Read};

mod pdf;

#[derive(Clone,Copy)]
enum Location { Paragraph(usize), Table(usize,usize), Pdf(usize) }

/// 将位置与原文分开保存，绝不把提示文字拼进题干、答案或发给 AI 的内容。
#[derive(Default)]
pub struct Document {
    pub text: String,
    lines: Vec<Location>,
    pages: usize,
}
impl Document {
    fn line(&mut self,text:&str,location:Location){
        self.text.push_str(text);
        self.text.push('\n');
        self.lines.extend(text.split('\n').map(|_|location));
    }
    pub fn location(&self,line:usize)->Option<String>{
        Some(match *self.lines.get(line.checked_sub(1)?)? {
            Location::Paragraph(n)=>format!("Word 第 {n} 段"),
            Location::Table(t,r)=>format!("Word 表 {t} 第 {r} 行"),
            Location::Pdf(n)=>format!("PDF 第 {n} 页"),
        })
    }
}

pub fn located(bytes:&[u8],kind:&str)->Result<Document,String>{
    match kind {
        "docx"=>word_document(bytes),
        "pdf"=>pdf::read(bytes),
        _=>Err("暂不支持这种文档格式".into()),
    }
}
pub fn docx_text(bytes: &[u8]) -> Result<String, String> {
    Ok(word_document(bytes)?.text)
}
pub fn pdf_text(bytes: &[u8]) -> Result<(String,usize), String> {
    let doc=pdf::read(bytes)?;
    Ok((doc.text,doc.pages))
}

fn word_document(bytes:&[u8])->Result<Document,String>{
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("无法打开 Word 文件（不是有效的 .docx？）：{}", e))?;
    let mut xml = Vec::new();
    {
        let mut f = archive.by_name("word/document.xml")
            .map_err(|_| "Word 文件里没有找到正文（word/document.xml）".to_string())?;
        const LIMIT:usize=96*1024*1024;
        if f.size()>LIMIT as u64 {return Err("Word 解压后的正文过大，请按章节拆分后导入".into());}
        let size=f.size() as usize;
        crate::parse_progress::step("正在解压 Word 正文",0,size)?;
        xml.reserve(size);
        let mut part=[0u8;65536];
        loop {
            let n=f.read(&mut part).map_err(|e|format!("读取 Word 正文失败：{e}"))?;
            if n==0 {break;}
            if xml.len()+n>LIMIT {return Err("Word 正文过大，请按章节拆分后导入".into());}
            xml.extend_from_slice(&part[..n]);
            crate::parse_progress::step("正在解压 Word 正文",xml.len(),size)?;
        }
    }
    let xml=String::from_utf8(xml).map_err(|_|"无法读取 Word 正文的文字编码".to_owned())?;
    let mut styles = String::new();
    if let Ok(file) = archive.by_name("word/styles.xml") {
        file.take(4 * 1024 * 1024).read_to_string(&mut styles)
            .map_err(|_| "无法读取 Word 的字符样式".to_owned())?;
    }
    parse_word_xml(&xml,&answer_styles(&styles))
}

/// 非空白字符数
pub fn count_chars(s: &str) -> usize {
    s.chars().filter(|c| !c.is_whitespace()).count()
}

// 直接写入当前文字块。常见的纯文本不分配临时字符串，未知实体按原文保留。
fn append_text(out: &mut String, text: &str) {
    let mut parts = text.split('&');
    out.push_str(parts.next().unwrap_or_default());
    for part in parts {
        if let Some((entity, tail)) = part.split_once(';') {
            let ch = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                s if s.starts_with("#x") || s.starts_with("#X") =>
                    u32::from_str_radix(&s[2..], 16).ok().and_then(char::from_u32),
                s => s.strip_prefix('#').and_then(|n| n.parse().ok()).and_then(char::from_u32),
            };
            if let Some(c) = ch {
                out.push(c);
                out.push_str(tail);
                continue;
            }
        }
        out.push('&');
        out.push_str(part);
    }
}

/// 格式标记的标签：抽取 Word 时把带颜色 / 高亮 / 下划线的文字包成 ⟪红⟫…⟪/红⟫ 这样的标记，
/// 让 AI 知道哪些字在原文档里被特殊标出（红字、彩色字、高亮常是答案；下划线常是填空的答案）
pub const MARK_RED: &str = "红";
pub const MARK_COLOR: &str = "彩";
pub const MARK_HIGHLIGHT: &str = "高亮";
pub const MARK_UNDERLINE: &str = "下划线";
pub const MARK_ANSWER: &str = "答案";
pub const MARK_LABELS: [&str; 5] = [MARK_RED, MARK_COLOR, MARK_HIGHLIGHT, MARK_UNDERLINE, MARK_ANSWER];

/// Word 可把正确答案定义为命名字符样式，正文只通过 rStyle 引用。
/// 同一份模板另存时 styleId 可能改变，按样式名识别，避免把超链接和标题蓝误判为答案。
fn answer_styles(xml: &str) -> std::collections::HashSet<&str> {
    let mut ids = std::collections::HashSet::new();
    for style in xml.split("<w:style").skip(1) {
        let Some((attr, rest)) = style.split_once('>') else { continue };
        if attr_value(attr, "w:type") != Some("character") { continue; }
        let Some(id) = attr_value(attr, "w:styleId") else { continue };
        let Some((_, val)) = rest.split_once("<w:name") else { continue };
        let name = attr_value(val.split('>').next().unwrap_or(""), "w:val").unwrap_or("");
        if matches!(name.trim(), "随题答案" | "正确答案" | "参考答案" | "标准答案" | "填空答案" | "答案" | "答案文字")
            || name.eq_ignore_ascii_case("answer") || name.eq_ignore_ascii_case("correct answer")
        {
            ids.insert(id);
        }
    }
    ids
}

/// 一个文字块（w:r）的格式
#[derive(Default, Clone)]
struct RunStyle {
    /// Some("红") / Some("彩")；黑色、自动色为 None
    color: Option<&'static str>,
    answer: bool,
    highlight: bool,
    underline: bool,
}

/// 读开始标签里的属性值：`w:val="FF0000"` / `w:val='FF0000'`
fn attr_value<'a>(body: &'a str, attr: &str) -> Option<&'a str> {
    let mut rest = body;
    while let Some(pos) = rest.find(attr) {
        let before = &rest[..pos];
        let prev_ok = before.chars().next_back().map(|c| c.is_whitespace()).unwrap_or(true);
        let after_name = &rest[pos + attr.len()..];
        if prev_ok {
            if let Some(t) = after_name.trim_start().strip_prefix('=') {
                let t = t.trim_start();
                let quote = t.chars().next();
                if quote == Some('"') || quote == Some('\'') {
                    let q = quote.unwrap();
                    let t = &t[1..];
                    if let Some(e) = t.find(q) {
                        return Some(&t[..e]);
                    }
                }
            }
        }
        rest = after_name;
    }
    None
}

/// 把 w:color 的色值归类成「红」或「彩」；黑色 / 深灰 / 白色 / 自动色返回 None（不算彩色）
fn classify_color(val: Option<&str>, theme: Option<&str>) -> Option<&'static str> {
    let hex = val.unwrap_or("").trim().trim_start_matches('#').to_ascii_uppercase();
    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        let r = i32::from_str_radix(&hex[0..2], 16).unwrap_or(0);
        let g = i32::from_str_radix(&hex[2..4], 16).unwrap_or(0);
        let b = i32::from_str_radix(&hex[4..6], 16).unwrap_or(0);
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        if max < 60 || min > 225 || max - min < 40 {
            // 黑 / 深灰 / 白 / 浅灰：不算颜色
            return None;
        }
        // 偏红：R 明显高于 G、B，且 G、B 接近（纯红、深红、玫红、橙红）
        if r >= 120 && r - g >= 60 && r - b >= 60 && (g - b).abs() <= 70 {
            return Some(MARK_RED);
        }
        return Some(MARK_COLOR);
    }
    // 没有具体色值：看主题色（如 w:themeColor="accent2"）
    match theme.unwrap_or("") {
        "" | "none" | "text1" | "background1" | "dk1" | "lt1" | "dk2" => None,
        _ => Some(MARK_COLOR),
    }
}

/// 文字里有没有「真正的字」（字母 / 数字 / 汉字）
fn has_word_char(s: &str) -> bool {
    s.chars().any(|c| c.is_alphanumeric())
}

/// 结束一个文字块：按格式给它包上标记后写入段落 / 单元格。
/// 带下划线或高亮、内容却只有空白（Word 里手画的填空横线 / 荧光笔涂的空位）→ 直接输出 ____。
fn flush_run(para: &mut String, cell: &mut String, in_cell: bool, run_text: &mut String, style: &RunStyle) {
    let raw = std::mem::take(run_text);
    if raw.is_empty() {
        return;
    }
    let target = if in_cell { cell } else { para };
    if style.answer {
        target.push_str("⟪答案⟫");
        target.push_str(&raw);
        target.push_str("⟪/答案⟫");
        return;
    }
    if (style.underline || style.highlight) && !has_word_char(&raw) {
        target.push_str("____");
        return;
    }
    let mut s = raw;
    if style.underline {
        s = format!("⟪{}⟫{}⟪/{}⟫", MARK_UNDERLINE, s, MARK_UNDERLINE);
    }
    if style.highlight {
        s = format!("⟪{}⟫{}⟪/{}⟫", MARK_HIGHLIGHT, s, MARK_HIGHLIGHT);
    }
    if let Some(c) = style.color {
        s = format!("⟪{}⟫{}⟪/{}⟫", c, s, c);
    }
    target.push_str(&s);
}

/// 相邻的同种标记合并：⟪红⟫甲⟪/红⟫⟪红⟫乙⟪/红⟫ → ⟪红⟫甲乙⟪/红⟫
pub fn merge_adjacent_marks(text: &str) -> String {
    let mut s = text.to_string();
    for label in MARK_LABELS {
        let close_open = format!("⟪/{}⟫⟪{}⟫", label, label);
        while s.contains(&close_open) {
            s = s.replace(&close_open, "");
        }
    }
    s
}

/// 解析 word/document.xml：段落 → 每段一行；表格 → 每行以制表符分隔单元格
///
/// 同时读取每个文字块（w:r）的字体颜色、高亮 / 底纹、下划线：
/// - 红色文字 → ⟪红⟫…⟪/红⟫；其他彩色 → ⟪彩⟫…⟪/彩⟫；高亮 → ⟪高亮⟫…⟪/高亮⟫；带下划线的文字 → ⟪下划线⟫…⟪/下划线⟫
/// - 带下划线或高亮、内容却只有空白的文字块（Word 里常见的填空横线 / 涂出来的空位）→ 直接输出 ____
fn parse_word_xml(xml: &str, answers: &std::collections::HashSet<&str>) -> Result<Document,String> {
    let mut out = Document::default();
    let mut in_table = false;
    let (mut paragraph,mut table,mut table_row)=(0,0,0);
    let mut wrote_table=false;
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_cell = false;
    let mut para = String::new();
    let mut in_run = false;
    let mut in_rpr = false;
    let mut run_text = String::new();
    let mut run_style = RunStyle::default();
    let mut i = 0usize;
    let n = xml.len();
    let mut next=0;
    while i < n {
        if i>=next {
            crate::parse_progress::step("正在提取 Word 段落和表格",i,n)?;
            next=i+65536;
        }
        let Some(rel) = xml[i..].find('<') else { break };
        i += rel;
        if xml[i..].starts_with("<!--") {
            if let Some(e) = xml[i..].find("-->") {
                i += e + 3;
                continue;
            }
            break;
        }
        if xml[i..].starts_with("<?") || xml[i..].starts_with("<!") {
            if let Some(e) = xml[i..].find('>') {
                i += e + 1;
                continue;
            }
            break;
        }
        let Some(end_rel) = xml[i..].find('>') else { break };
        let tag = &xml[i + 1..i + end_rel];
        i += end_rel + 1;
        if tag.is_empty() {
            continue;
        }
        let closing = tag.starts_with('/');
        let self_closing = tag.ends_with('/');
        let body = if closing { &tag[1..] } else { tag };
        let name_end = body.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(body.len());
        let name = &body[..name_end];
        match name {
            "w:tbl" => {
                if closing {
                    if wrote_table {out.line("",Location::Table(table,table_row));}
                    in_table = false;
                } else if !self_closing {
                    in_table = true;
                    table+=1;
                    table_row=0;
                    wrote_table=false;
                }
            }
            "w:tr" => {
                if closing && in_table {
                    if row.iter().any(|c|!c.trim().is_empty()){
                        out.line(&row.join("\t"),Location::Table(table,table_row));
                        wrote_table=true;
                    }
                    row.clear();
                } else if !closing {
                    table_row+=1;
                    row.clear();
                }
            }
            "w:tc" => {
                if closing {
                    row.push(cell.trim().to_string());
                    cell.clear();
                    in_cell = false;
                } else if !self_closing {
                    cell.clear();
                    in_cell = true;
                }
            }
            "w:p" => {
                if !closing&&!in_cell {paragraph+=1;}
                if closing {
                    if in_run {
                        flush_run(&mut para, &mut cell, in_cell, &mut run_text, &run_style);
                        in_run = false;
                        in_rpr = false;
                    }
                    if in_cell {
                        if !cell.is_empty() && !cell.ends_with(' ') {
                            cell.push(' ');
                        }
                    } else {
                        let t = para.trim();
                        if !t.is_empty() {
                            out.line(t,Location::Paragraph(paragraph));
                        }
                        para.clear();
                    }
                } else if self_closing && !in_cell {
                    out.line("",Location::Paragraph(paragraph));
                }
            }
            "w:r" => {
                if closing {
                    if in_run {
                        flush_run(&mut para, &mut cell, in_cell, &mut run_text, &run_style);
                    }
                    in_run = false;
                    in_rpr = false;
                } else if !self_closing {
                    in_run = true;
                    in_rpr = false;
                    run_text.clear();
                    run_style = RunStyle::default();
                }
            }
            "w:rPr" => {
                if closing {
                    in_rpr = false;
                } else if !self_closing && in_run {
                    in_rpr = true;
                }
            }
            "w:rStyle" if in_run && in_rpr && !closing && !answers.is_empty() => {
                run_style.answer = attr_value(body, "w:val").is_some_and(|id| answers.contains(id));
            }
            "w:color" if in_run && in_rpr && !closing => {
                if let Some(c) = classify_color(attr_value(body, "w:val"), attr_value(body, "w:themeColor")) {
                    run_style.color = Some(c);
                }
            }
            "w:highlight" if in_run && in_rpr && !closing => {
                let v = attr_value(body, "w:val").unwrap_or("");
                if !v.is_empty() && !v.eq_ignore_ascii_case("none") {
                    run_style.highlight = true;
                }
            }
            "w:shd" if in_run && in_rpr && !closing => {
                let fill = attr_value(body, "w:fill").unwrap_or("").trim();
                if !fill.is_empty()
                    && !fill.eq_ignore_ascii_case("auto")
                    && !fill.eq_ignore_ascii_case("none")
                    && !fill.eq_ignore_ascii_case("FFFFFF")
                {
                    run_style.highlight = true;
                }
            }
            "w:u" if in_run && in_rpr && !closing => {
                let v = attr_value(body, "w:val").unwrap_or("single");
                if !v.is_empty() && !v.eq_ignore_ascii_case("none") {
                    run_style.underline = true;
                }
            }
            "w:t" | "m:t" | "w:tab" | "w:br" | "w:cr" | "w:drawing" | "w:pict" |
            "m:oMath" | "m:num" | "m:den" | "m:sup" | "m:sub" => {
                let dest = if in_run { &mut run_text } else if in_cell { &mut cell } else { &mut para };
                match name {
                    "w:t" | "m:t" if !closing && !self_closing => {
                        let end = if name == "w:t" { "</w:t>" } else { "</m:t>" };
                        if let Some(len) = xml[i..].find(end) {
                            append_text(dest, &xml[i..i + len]);
                            i += len + end.len();
                        }
                    }
                    "w:tab" | "w:br" | "w:cr" if !closing =>
                        dest.push(if in_cell { ' ' } else if name == "w:tab" { '\t' } else { '\n' }),
                    "w:drawing" | "w:pict" if !closing => dest.push_str("【缺图】"),
                    "m:oMath" if !closing => dest.push_str("【公式】"),
                    "m:num" | "m:den" | "m:sup" | "m:sub" if closing => dest.push(')'),
                    "m:num" => dest.push('('),
                    "m:den" => dest.push_str("/("),
                    "m:sup" => dest.push_str("^("),
                    "m:sub" => dest.push_str("_("),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    if in_run {
        flush_run(&mut para, &mut cell, in_cell, &mut run_text, &run_style);
    }
    let t = para.trim();
    if !t.is_empty() {out.line(t,Location::Paragraph(paragraph.max(1)));}
    crate::parse_progress::step("正在提取 Word 段落和表格",n,n)?;
    if out.text.contains('⟪'){out.text=merge_adjacent_marks(&out.text);}
    Ok(out)
}

#[cfg(test)]
fn parse_document_xml(xml:&str,answers:&std::collections::HashSet<&str>)->String {
    parse_word_xml(xml,answers).unwrap().text
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Write;

    /// 在测试里现场拼一个最小 .docx（zip 里只有 word/document.xml）
    pub fn make_docx(body_xml: &str) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts: zip::write::SimpleFileOptions =
                zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("word/document.xml", opts).unwrap();
            let doc = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{}</w:body></w:document>"#,
                body_xml
            );
            zw.write_all(doc.as_bytes()).unwrap();
            zw.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn docx_paragraphs_and_tables() {
        let xml = r#"<w:p><w:r><w:t>一、单项选择题</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>题型</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>题干</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>答案</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>单选</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1 &amp; 1 等于几？</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:r><w:t>2. 下列</w:t></w:r><w:r><w:t xml:space="preserve"> 说法正确</w:t></w:r><w:r><w:br/><w:t>的是</w:t></w:r></w:p>"#;
        let bytes = make_docx(xml);
        let text = docx_text(&bytes).unwrap();
        assert!(text.contains("一、单项选择题"), "{text}");
        assert!(text.contains("题型\t题干\t答案"), "{text}");
        assert!(text.contains("单选\t1 & 1 等于几？\tB"), "{text}");
        assert!(text.contains("2. 下列 说法正确\n的是"), "{text}");
    }

    #[test]
    fn custom_character_style_joins_runs_without_capturing_links() {
        let styles = answer_styles(r#"<w:styles>
          <w:style w:type="character" w:styleId="X92"><w:name w:val="随题答案"/></w:style>
          <w:style w:type="character" w:styleId="L"><w:name w:val="Hyperlink"/></w:style>
          <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="答案"/></w:style>
        </w:styles>"#);
        assert_eq!(styles.len(), 1);
        let text = parse_document_xml(r#"<w:document><w:body><w:p>
            <w:r><w:rPr><w:rStyle w:val="L"/></w:rPr><w:t>位置</w:t></w:r>
            <w:r><w:rPr><w:rStyle w:val="X92"/></w:rPr><w:t>上</w:t></w:r>
            <w:r><w:rPr><w:rStyle w:val="X92"/></w:rPr><w:t>海</w:t></w:r>
        </w:p></w:body></w:document>"#, &styles);
        assert_eq!(text.trim(), "位置⟪答案⟫上海⟪/答案⟫");
    }

    #[test]
    fn docx_invalid_bytes() {
        assert!(docx_text(b"not a zip").is_err());
    }

    #[test]
    fn docx_color_highlight_and_underline_marks() {
        let xml = r#"<w:p><w:r><w:t>1. 判断：光年是时间单位。</w:t></w:r></w:p>
<w:p><w:r><w:t>答案：</w:t></w:r><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>错</w:t></w:r></w:p>
<w:p><w:r><w:t>2. 我国现存最早的农书是《</w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">    </w:t></w:r><w:r><w:t>》。</w:t></w:r></w:p>
<w:p><w:r><w:t>3. 下列属于</w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>齐民要术</w:t></w:r><w:r><w:t>的是</w:t></w:r><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>重点</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:color w:val="0070C0"/></w:rPr><w:t>蓝色</w:t></w:r><w:r><w:rPr><w:color w:val="000000"/></w:rPr><w:t>黑色</w:t></w:r><w:r><w:rPr><w:shd w:val="clear" w:fill="FFFF00"/></w:rPr><w:t>底纹</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>甲</w:t></w:r><w:r><w:rPr><w:color w:val="C00000"/></w:rPr><w:t>乙</w:t></w:r></w:p>
<w:p><w:pPr><w:rPr><w:color w:val="FF0000"/><w:u w:val="single"/></w:rPr></w:pPr><w:r><w:t>普通段落</w:t></w:r></w:p>
<w:p><w:r><w:t>4. 被称为“诗圣”的唐代诗人是</w:t></w:r><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve">      </w:t></w:r><w:r><w:t>。</w:t></w:r></w:p>"#;
        let text = docx_text(&make_docx(xml)).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert!(lines.contains(&"答案：⟪红⟫错⟪/红⟫"), "{text}");
        assert!(lines.contains(&"2. 我国现存最早的农书是《____》。"), "{text}");
        // 高亮涂出来的空位也算空
        assert!(lines.contains(&"4. 被称为“诗圣”的唐代诗人是____。"), "{text}");
        assert!(lines.contains(&"3. 下列属于⟪下划线⟫齐民要术⟪/下划线⟫的是⟪高亮⟫重点⟪/高亮⟫"), "{text}");
        assert!(lines.contains(&"⟪彩⟫蓝色⟪/彩⟫黑色⟪高亮⟫底纹⟪/高亮⟫"), "{text}");
        // 相邻的同色文字块合并
        assert!(lines.contains(&"⟪红⟫甲乙⟪/红⟫"), "{text}");
        // 段落属性（w:pPr）里的 rPr 不能算到文字上
        assert!(lines.contains(&"普通段落"), "{text}");
    }

    #[test]
    fn color_classification() {
        assert_eq!(classify_color(Some("FF0000"), None), Some(MARK_RED));
        assert_eq!(classify_color(Some("c00000"), None), Some(MARK_RED));
        assert_eq!(classify_color(Some("0070C0"), None), Some(MARK_COLOR));
        assert_eq!(classify_color(Some("000000"), None), None);
        assert_eq!(classify_color(Some("auto"), None), None);
        assert_eq!(classify_color(Some("auto"), Some("accent2")), Some(MARK_COLOR));
        assert_eq!(classify_color(Some("auto"), Some("text1")), None);
        assert_eq!(classify_color(Some("FFFFFF"), None), None);
    }

    #[test]
    fn math_and_drawing_remain_in_place() {
        let body = r#"<w:p><w:r><w:t>图</w:t><w:drawing/></w:r><m:oMath><m:f>
            <m:num><m:r><m:t>x</m:t></m:r><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:num>
            <m:den><m:r><m:t>3</m:t></m:r></m:den></m:f></m:oMath></w:p>"#;
        let text = docx_text(&make_docx(body)).unwrap();
        assert!(text.contains("图【缺图】【公式】(x^(2))/(3)"), "{text}");
    }

    #[test]
    fn entities_decode() {
        let mut out = String::new();
        append_text(&mut out, "a &amp; b &lt;c&gt; &#x4E2D;&#25991; &unknown;&&amp;");
        assert_eq!(out, "a & b <c> 中文 &unknown;&&");
    }
}
