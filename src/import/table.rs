//! 表格按完整记录解析。不同批次的题目共用同一份表头和阅读材料。
use super::{col_kind, finalize, normalize_qtype, Col, OptionItem, ParsedRow, RawFields};
use crate::extract::Document;

#[derive(Default)]
struct Table<'a> {
    originals: Option<&'a mut super::Originals>,
    cols: Vec<Option<Col>>,
    shared: String,
    group: Option<&'static str>,
    last_chapter: String,
    out: Vec<ParsedRow>,
}

impl Table<'_> {
    fn push(&mut self, line: usize, location: String, mut r: Vec<String>) -> Result<(), String> {
        let mut filled = r.iter().enumerate().filter(|(_, v)| !v.trim().is_empty());
        let Some((first, _)) = filled.next() else {
            self.shared.clear();
            self.group = None;
            return Ok(());
        };
        if self.cols.is_empty() {
            let cols = r.iter().map(|h| col_kind(h)).collect::<Vec<_>>();
            if cols.iter().any(|c| matches!(c, Some(Col::Stem))) {
                self.cols = cols;
            }
            return Ok(());
        }
        // 忽略 Word 中表格外的说明段落。
        if filled.next().is_none()
            && self.cols.len() >= 4
            && !matches!(self.cols.get(first), Some(Some(Col::Stem)))
        {
            return Ok(());
        }
        let (mut module, mut book, mut number, mut serial) =
            (String::new(), String::new(), String::new(), String::new());
        let mut raw = RawFields::new(line);
        if let Some(originals) = self.originals.as_deref_mut() {
            // 只显示能识别的题目列，避免把工作簿内无关的个人信息带进预检。
            originals.push(
                self.cols
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| c.is_some())
                    .map(|(i, _)| r.get(i).map_or("", String::as_str)),
            );
        }
        for (ci, col) in self.cols.iter().enumerate() {
            let Some(value) = r.get_mut(ci) else { continue };
            let val = if value.trim().len() == value.len() {
                std::mem::take(value)
            } else {
                value.trim().to_string()
            };
            match col {
                Some(Col::Module) => module = val,
                Some(Col::Page) => book = val,
                Some(Col::Number) => number = val,
                Some(Col::Serial) => serial = val,
                Some(Col::Qtype) => raw.raw_type = val,
                Some(Col::Stem) => raw.stem = val,
                Some(Col::Passage) => raw.passage = val,
                Some(Col::Words) => raw.options.extend(crate::english::words(&val)),
                Some(Col::Opt(n)) => {
                    if !val.is_empty() {
                        raw.options.push(OptionItem {
                            key: ((b'A' + *n as u8) as char).to_string(),
                            text: val,
                        });
                    }
                }
                Some(Col::Answer) => raw.raw_answer = val,
                Some(Col::Explanation) => raw.explanation = val,
                Some(Col::Chapter) => raw.chapter = val,
                Some(Col::Knowledge) => raw.knowledge = val,
                Some(Col::Difficulty) => raw.difficulty_raw = val,
                Some(Col::Tags) => raw.tags = val,
                Some(Col::Source) => raw.source = val,
                None => {}
            }
        }
        if !module.is_empty() {
            if raw.chapter.is_empty() {
                raw.chapter = module;
            } else if raw.chapter != module {
                raw.chapter = format!("{} · {}", module, raw.chapter);
            }
        }
        let original = [number.as_str(), serial.as_str()]
            .into_iter()
            .find(|v| !matches!(*v, "" | "—" | "-" | "无"))
            .map(str::to_owned);
        // 原卷同一题号可能分属不同篇目。材料与章节分别存放，题源补充原编号和纸质书页码。
        for (key, value) in [("教材页码", book), ("原题号", number), ("序号", serial)] {
            if !value.is_empty() && !matches!(value.as_str(), "—" | "-" | "无") {
                if !raw.source.is_empty() {
                    raw.source.push_str(" · ");
                }
                raw.source.push_str(&format!("{key} {value}"));
            }
        }
        if raw.raw_type.is_empty() && !raw.passage.is_empty() {
            raw.raw_type = "reading".into();
        }
        if raw.raw_type.is_empty()
            && self.group.is_some()
            && raw.options.len() >= 2
            && raw.chapter == self.last_chapter
        {
            raw.raw_type = self.group.unwrap_or("").to_owned();
        }
        let kind = normalize_qtype(&raw.raw_type);
        if matches!(kind, Some("reading" | "cloze" | "listening"))
            || kind == Some("word_bank") && (!raw.passage.is_empty() || self.group == kind)
        {
            if kind != self.group || (!raw.chapter.is_empty() && raw.chapter != self.last_chapter) {
                self.shared.clear();
            }
            if raw.passage.is_empty() {
                raw.passage.clone_from(&self.shared);
            } else {
                self.shared.clone_from(&raw.passage);
            }
            if !raw.chapter.is_empty() {
                self.last_chapter.clone_from(&raw.chapter);
            }
            self.group = kind;
        } else {
            self.shared.clear();
            self.group = None;
        }
        let mut row = finalize(raw);
        row.location = location;
        if let Some(number) = original {
            row.original_no = number;
        }
        crate::parse_progress::row(&row)?;
        self.out.push(row);
        Ok(())
    }
    fn finish(self) -> Result<Vec<ParsedRow>, String> {
        if self.cols.is_empty() {
            return Err("没有找到「题干」列。请使用导入模板的表头：题型、题干、选项A…选项F、答案、解析、章节、知识点、难度。".into());
        }
        Ok(self.out)
    }
}

/// CSV 引号内的换行属于单元格内容。原始起止行和题目编号分别保留。
fn records(
    input: &str,
    delim: char,
    report: bool,
    mut visit: impl FnMut(usize, usize, Vec<String>) -> Result<(), String>,
) -> Result<(), String> {
    let mut cur = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = input.char_indices().peekable();
    let (mut first, mut line, mut next) = (1, 1, 0);
    while let Some((idx, c)) = chars.next() {
        if report && idx >= next {
            crate::parse_progress::step("正在识别表格", idx, input.len())?;
            next = idx + 65536;
        }
        if c == '"' {
            if quoted && matches!(chars.peek(), Some((_, '"'))) {
                field.push('"');
                chars.next();
            } else if quoted || field.trim_start().is_empty() {
                quoted = !quoted;
            } else {
                // 程序代码中的双引号属于题干内容，不影响下一行的边界。
                field.push(c);
            }
        } else if c == '\n' || c == '\r' {
            if c == '\r' && matches!(chars.peek(), Some((_, '\n'))) {
                chars.next();
            }
            if quoted {
                field.push('\n');
            } else {
                cur.push(std::mem::take(&mut field));
                visit(first, line, std::mem::take(&mut cur))?;
                first = line + 1;
            }
            line += 1;
        } else if !quoted && c == delim {
            cur.push(std::mem::take(&mut field));
        } else {
            field.push(c);
        }
    }
    if quoted && report {
        return Err(format!("第 {first} 行的双引号未闭合，请核对表格。"));
    }
    if !field.is_empty() || !cur.is_empty() {
        cur.push(field);
        visit(first, line, cur)?;
    }
    if report {
        crate::parse_progress::step("正在识别表格", input.len(), input.len())?;
    }
    Ok(())
}
pub(super) fn header(line: &str, delim: char) -> Vec<String> {
    let mut fields = Vec::new();
    // 表头探测只读单行，回调不会失败或发出预览。
    let _ = records(line, delim, false, |_, _, r| {
        fields = r;
        Ok(())
    });
    fields
}
pub(super) fn csv(input: &str, doc: Option<&Document>) -> Result<Vec<ParsedRow>, String> {
    let delim = super::table_delimiter(input).unwrap_or_else(|| {
        let first = input.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        if first.contains('\t') {
            '\t'
        } else {
            ','
        }
    });
    let mut table = Table::default();
    records(input, delim, true, |start, end, cells| {
        let location = doc.and_then(|d| d.location(start)).unwrap_or_else(|| {
            if start == end {
                format!("第 {start} 行")
            } else {
                format!("第 {start} 至 {end} 行")
            }
        });
        table.push(start, location, cells)
    })?;
    table.finish()
}

fn cell_to_string(c: &impl calamine::DataType) -> String {
    if let Some(s) = c.get_string() {
        s.trim().to_owned()
    } else if let Some(n) = c.get_int() {
        n.to_string()
    } else if let Some(n) = c.get_float() {
        if n.fract() == 0.0 {
            (n as i64).to_string()
        } else {
            n.to_string()
        }
    } else if let Some(b) = c.get_bool() {
        if b {
            "对".into()
        } else {
            "错".into()
        }
    } else {
        c.get_datetime_iso()
            .or_else(|| c.get_duration_iso())
            .unwrap_or_default()
            .to_owned()
    }
}

pub(super) fn xlsx(
    bytes: &[u8],
    originals: Option<&mut super::Originals>,
) -> Result<Vec<ParsedRow>, String> {
    use calamine::{open_workbook_auto_from_rs, Reader, Sheets};
    crate::parse_progress::step("正在打开 Excel 文件", 0, 0)?;
    let mut book = open_workbook_auto_from_rs(std::io::Cursor::new(bytes))
        .map_err(|e| format!("无法读取 Excel 文件：{e}"))?;
    let name = book
        .sheet_names()
        .into_iter()
        .next()
        .ok_or("Excel 文件中没有工作表")?;
    let mut table = Table {
        originals,
        ..Default::default()
    };
    let location = |n| format!("工作表「{name}」第 {n} 行");
    let Sheets::Xlsx(xlsx) = &mut book else {
        // 兼容早期接口能自动识别的其他工作簿。只读第一张工作表，保留物理行坐标。
        let range = book
            .worksheet_range(&name)
            .map_err(|e| format!("读取工作表失败：{e}"))?;
        let first = range.start().map_or(1, |(r, _)| r as usize + 1);
        for (i, r) in range.rows().enumerate() {
            if i % 64 == 0 {
                crate::parse_progress::step("正在识别 Excel 工作表", i, range.height())?;
            }
            table.push(
                first + i,
                location(first + i),
                r.iter().map(cell_to_string).collect(),
            )?;
        }
        return table.finish();
    };
    let mut stream = xlsx
        .worksheet_cells_reader(&name)
        .map_err(|e| format!("读取工作表失败：{e}"))?;
    let estimate = stream.dimensions().end.0 as usize;
    let total = if estimate > 0 { estimate + 1 } else { 0 };
    let mut cells = Vec::new();
    let (mut line, mut seen) = (0usize, 0usize);
    crate::parse_progress::step("正在识别 Excel 工作表", 0, total)?;
    while let Some(cell) = stream
        .next_cell()
        .map_err(|e| format!("读取工作表失败：{e}"))?
    {
        let (y, x) = cell.get_position();
        let row = y as usize + 1;
        if row < line || x >= 16_384 {
            return Err("工作表行列位置异常，请检查表格。".into());
        }
        if row != line {
            if line != 0 {
                table.push(line, location(line), std::mem::take(&mut cells))?;
                if row > line + 1 {
                    table.shared.clear();
                    table.group = None;
                }
            }
            line = row;
        }
        seen += 1;
        if seen % 256 == 0 {
            crate::parse_progress::step(
                "正在识别 Excel 工作表",
                line,
                if line > total { 0 } else { total },
            )?;
        }
        let value = cell_to_string(cell.get_value());
        if value.is_empty() {
            continue;
        }
        let col = x as usize;
        if col >= cells.len() {
            cells.resize_with(col + 1, String::new);
        }
        cells[col] = value;
    }
    if line != 0 {
        table.push(line, location(line), cells)?;
    }
    crate::parse_progress::step("正在识别 Excel 工作表", line, line)?;
    table.finish()
}
