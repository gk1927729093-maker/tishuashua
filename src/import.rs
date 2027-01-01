//! 导入引擎：CSV / TXT 粘贴文字 / Excel(.xlsx) → 结构化题目 + 预检报告

use crate::models::OptionItem;
use crate::question::{extract_letters, fingerprint, normalize_answer, normalize_judge, normalize_qtype};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ParsedRow {
    /// 原始行号（表格为 Excel 行号；文本为题目起始行号）
    pub row: usize,
    #[serde(default, skip_serializing_if="String::is_empty")]
    pub original_no: String,
    #[serde(default, skip_serializing_if="String::is_empty")]
    pub location: String,
    pub qtype: String,
    pub raw_type: String,
    pub stem: String,
    pub options: Vec<OptionItem>,
    pub answer: String,
    pub raw_answer: String,
    pub explanation: String,
    pub chapter: String,
    pub knowledge: String,
    pub difficulty: i64,
    pub tags: String,
    pub source: String,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    /// ok / warn / error
    pub status: String,
    #[serde(skip_deserializing)]
    pub fingerprint: String,
}

impl ParsedRow {
    pub fn is_importable(&self) -> bool {
        self.status != "error"
    }
}

#[derive(Clone, Debug, Default)]
struct RawFields {
    row: usize,
    raw_type: String,
    passage: String,
    stem: String,
    options: Vec<OptionItem>,
    raw_answer: String,
    explanation: String,
    chapter: String,
    knowledge: String,
    difficulty_raw: String,
    tags: String,
    source: String,
}

impl RawFields {
    fn new(row: usize) -> Self {
        Self { row, ..Default::default() }
    }
}

#[derive(Clone, Copy, Debug)]
enum Col {
    Module,
    Page,
    Serial,
    Number,
    Qtype,
    Stem,
    Passage,
    Words,
    Opt(usize),
    Answer,
    Explanation,
    Chapter,
    Knowledge,
    Difficulty,
    Tags,
    Source,
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

// 按完整列名识别表头。英文原文里的 system、question 和逗号很常见。
fn table_delimiter(content: &str) -> Option<char> {
    for line in content.trim_start_matches('\u{feff}').lines().filter(|l| !l.trim().is_empty()).take(8) {
        for delim in ['\t', ','] {
            if !line.contains(delim) {
                continue;
            }
            let mut stem = false;
            let mut other = false;
            for cell in &table::header(line, delim) {
                match col_kind(cell) {
                    Some(Col::Stem) => stem = true,
                    Some(_) => other = true,
                    None => {}
                }
            }
            if stem && other {
                return Some(delim);
            }
        }
    }
    None
}

/// 自动判断内容是 CSV 表格还是逐题文本（表头可能不在第一行，例如前面有标题）
pub fn detect_format(content: &str) -> &'static str {
    if table_delimiter(content).is_some() { "csv" } else { "text" }
}

/// 这一行看起来是不是一道新题的开头（用于 AI 分块时优先在题目边界断开）
pub fn looks_like_question_start(line: &str) -> bool {
    question_number(line).is_some()
}

/// 去掉抽取 Word 时加上的格式标记（⟪红⟫…⟪/红⟫、⟪彩⟫、⟪高亮⟫、⟪下划线⟫ 等），只保留文字。
/// 标记是给 AI 看的线索；入库的题干、选项、答案里不能带。
pub fn strip_marks(s: &str) -> String {
    if !s.contains('⟪') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('⟪') {
        out.push_str(&rest[..p]);
        let after = &rest[p + '⟪'.len_utf8()..];
        match after.find('⟫') {
            Some(e) => rest = &after[e + '⟫'.len_utf8()..],
            None => {
                out.push_str(&rest[p..]);
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

pub fn parse_content(content:&str,format:Option<&str>)->Result<Vec<ParsedRow>,String>{
    parse(content,format,None)
}

pub fn parse_document(doc:&crate::extract::Document,format:Option<&str>)->Result<Vec<ParsedRow>,String>{
    parse(&doc.text,format,Some(doc))
}

fn parse(content:&str,format:Option<&str>,doc:Option<&crate::extract::Document>)->Result<Vec<ParsedRow>,String>{
    let content=content.trim_start_matches('\u{feff}');
    if content.trim().is_empty(){return Err("内容为空：请粘贴题目文本或上传文件".into());}
    let fmt=match format{Some("csv")=>"csv",Some("text")=>"text",_=>detect_format(content)};
    let mut rows=if fmt=="csv"{
        let cleaned=content.contains('⟪').then(||strip_marks(content));
        table::csv(cleaned.as_deref().unwrap_or(content),doc)?
    }else{parse_text_rows(content,doc)?};
    if rows.is_empty(){return Err("没有识别到任何题目。文本格式请参考：题号. 题干 / A. 选项 / 答案：X / 解析：…".into());}
    check_duplicates(&mut rows)?;
    Ok(rows)
}

mod table;
mod original;
pub(crate) use original::Originals;
#[cfg(test)]
mod locations;

/// Excel 和 XLSM 逐行读取第一张工作表，不复制整个文件和所有空白单元格。
pub fn parse_xlsx(bytes:&[u8])->Result<Vec<ParsedRow>,String>{
    parse_xlsx_rows(bytes,None)
}

pub(crate) fn parse_xlsx_rows(bytes:&[u8],originals:Option<&mut Originals>)->Result<Vec<ParsedRow>,String>{
    let mut rows=table::xlsx(bytes,originals)?;
    check_duplicates(&mut rows)?;
    Ok(rows)
}

fn col_kind(h: &str) -> Option<Col> {
    let h = strip_marks(h);
    let lower: String = h
        .trim()
        .trim_start_matches('\u{feff}')
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !"_-（）()".contains(*c))
        .collect();
    let letter=lower.strip_prefix("选项").or_else(|| lower.strip_prefix("option")).unwrap_or(&lower);
    if letter.len()==1 && matches!(letter.as_bytes()[0],b'g'..=b'z') {
        return Some(Col::Opt((letter.as_bytes()[0]-b'a') as usize));
    }
    match lower.as_str() {
        "模块" | "试卷模块" | "所属模块" | "单元" | "module" | "section" => Some(Col::Module),
        "页码" | "教材页码" | "教材页" | "page" | "pages" => Some(Col::Page),
        "序号" | "serial" => Some(Col::Serial),
        "题号" | "原题号" | "小题号" | "questionno" => Some(Col::Number),
        "材料" | "阅读材料" | "原文" | "阅读原文" | "听力原文" | "听力材料" | "文章" | "passage" | "material" => Some(Col::Passage),
        "词库" | "备选词" | "wordbank" | "词汇表" => Some(Col::Words),
        "题型" | "类型" | "type" | "qtype" | "questiontype" => Some(Col::Qtype),
        "题干" | "题目" | "问题" | "题目内容" | "stem" | "question" => Some(Col::Stem),
        "选项a" | "a" | "optiona" | "选项1" => Some(Col::Opt(0)),
        "选项b" | "b" | "optionb" | "选项2" => Some(Col::Opt(1)),
        "选项c" | "c" | "optionc" | "选项3" => Some(Col::Opt(2)),
        "选项d" | "d" | "optiond" | "选项4" => Some(Col::Opt(3)),
        "选项e" | "e" | "optione" | "选项5" => Some(Col::Opt(4)),
        "选项f" | "f" | "optionf" | "选项6" => Some(Col::Opt(5)),
        "答案" | "正确答案" | "参考答案" | "answer" | "key" => Some(Col::Answer),
        "解析" | "详解" | "答案解析" | "explanation" | "analysis" | "explain" => Some(Col::Explanation),
        "章节" | "chapter" => Some(Col::Chapter),
        "知识点" | "考点" | "knowledge" | "knowledgepoint" => Some(Col::Knowledge),
        "难度" | "difficulty" | "level" => Some(Col::Difficulty),
        "标签" | "tags" | "tag" => Some(Col::Tags),
        "来源" | "source" => Some(Col::Source),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// 逐题文本
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Field {
    Stem,
    Passage,
    Explanation,
    Option(usize),
    Ignore,
}

mod inline;

// 只在阅读和完形的材料段区分数量与题号，如“2024 was ...”“3.5 million ...”。
// 有选项或答案的数字开头小题仍独立预检，避免把缺少部分选项的题吞进原文。
fn article_number(line: &str, following: &[&str]) -> bool {
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || line.contains(['?', '？']) {
        return false;
    }
    let after = &line[digits..];
    let decimal = after.strip_prefix('.').is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()));
    let quantity = after.starts_with([' ', '\t', '　'])
        && (digits == 4 || after.trim_start().starts_with(|c: char| c.is_ascii_lowercase()));
    if !decimal && !quantity {
        return false;
    }
    for next in following.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if looks_like_question_start(next) {
            return true;
        }
        if option_for(next, true).is_some() || keyword_split(next).is_some() || next.starts_with('【') {
            break;
        }
    }
    false
}

#[cfg(test)]
pub fn parse_text(content: &str) -> Vec<ParsedRow> {
    parse_text_rows(content,None).unwrap()
}

fn parse_text_rows(content:&str,doc:Option<&crate::extract::Document>)->Result<Vec<ParsedRow>,String>{
    crate::parse_progress::step("正在整理题目",0,0)?;
    // 纯文字用于识别题号和选项，带标记的原行只用于恢复随题答案。
    let cleaned = content.contains('⟪').then(||strip_marks(content));
    let marked = cleaned.as_ref().map(|_|content.lines().collect::<Vec<_>>());
    let mut lines=Vec::new();
    let mut numbered=false;
    for line in cleaned.as_deref().unwrap_or(content).lines(){
        if lines.len()%2048==0{crate::parse_progress::step("正在整理题目",lines.len(),0)?;}
        let line=line.trim_end();
        numbered=numbered||looks_like_question_start(line);
        lines.push(line);
    }
    let mut chapter = String::new();
    let mut kind = None;
    let mut passage=String::new();
    let mut collecting=false;
    let mut rows = Vec::new();
    let mut start = None;
    for i in 0..=lines.len() {
        if i%64==0||i==lines.len(){crate::parse_progress::step("正在识别题干和答案",i,lines.len())?;}
        let line = lines.get(i).copied().unwrap_or("").trim();
        let question = numbered && looks_like_question_start(line)
            && !(collecting && article_number(line, &lines[i + 1..]));
        let english=match line {
            "【听力】"|"【听力理解】"|"【听力短文】"|"听力短文"|"Listening"=>Some("listening"),
            "【翻译】"|"【汉译英】"|"【段落翻译】"|"汉译英"|"段落翻译"|"Translation"=>Some("translation"),
            "【阅读理解】"|"【仔细阅读】"|"仔细阅读"|"阅读理解"|"【阅读理解题】"|"Reading Comprehension"=>Some("reading"),
            "【完形填空】"|"完形填空"|"【完形填空题】"|"Cloze"=>Some("cloze"),
            "【选词填空】"|"选词填空"|"【选词填空题】"|"Word Bank"=>Some("word_bank"),
            _=>None
        };
        let section = if !question { english.or_else(||inline::category(line)) } else {None};
        if collecting && !question && section.is_none() && i<lines.len(){
            let line=line.strip_prefix("材料：").or_else(||line.strip_prefix("【材料】")).unwrap_or(line);
            if !passage.is_empty(){passage.push('\n');}
            passage.push_str(line);
            continue;
        }
        let heading = if !question && section.is_none() {heading_name(line)} else {None};
        if question || section.is_some() || heading.is_some() || i==lines.len() || (!numbered && line.is_empty()) {
            if let Some(from) = start.take() {
                if let Some(mut fields) = parse_block(from + 1,&lines[from..i],kind) {
                    if fields.chapter.is_empty() { fields.chapter.clone_from(&chapter); }
                    if fields.raw_type.is_empty() { fields.raw_type = kind.unwrap_or("").to_owned(); }
                    if fields.passage.is_empty() && matches!(normalize_qtype(&fields.raw_type), Some("reading"|"cloze"|"listening")){
                        fields.passage.clone_from(&passage);
                    }
                    inline::resolve(&mut fields,marked.as_ref().and_then(|m|m.get(from)).copied().unwrap_or(lines[from]));
                    let mut row=finalize(fields);
                    row.location=doc.and_then(|d|d.location(row.row)).unwrap_or_else(||format!("第 {} 行",row.row));
                    if row.original_no.is_empty(){
                        if let Some((no,_))=question_number(lines[from]){row.original_no=no.to_owned();}
                    }
                    crate::parse_progress::row(&row)?;
                    rows.push(row);
                }
            }
        }
        if let Some(name) = heading {
            chapter = name;
            kind = None;
            collecting=false;passage.clear();
        } else if let Some(category) = section {
            kind = Some(category);
            collecting=crate::english::is_group(category)&&numbered;passage.clear();
        } else if question || (!numbered && start.is_none() && !line.is_empty()) {
            collecting=false;start = Some(i);
        }
    }
    Ok(rows)
}

/// 章节标题行 → 章节名（去掉「第一章」「一、」这类序号）。不是标题返回 None。
/// 认这些写法：「第一章 言语理解」「第二节 数量关系」「第一单元 …」「一、常识判断」「（一）常识判断」
/// 「【常识判断】」「单元一 常识判断」。只认短、没有句子标点、不像题目 / 选项 / 答案的行。
fn heading_name(line: &str) -> Option<String> {
    let t = line.trim();
    if matches!(t, "导言" | "绪论" | "引言" | "导论" | "前言") { return Some(t.to_owned()); }
    if t.contains('\t') && t.rsplit('\t').next()?.trim().chars().all(|c|c.is_ascii_digit()) { return None; }
    let n = t.chars().count();
    if n == 0 || n > 30 {
        return None;
    }
    if strip_question_number(t).is_some() || option_split(t).is_some() || keyword_split(t).is_some() {
        return None;
    }
    if t.contains('_')
        || t.contains('＿')
        || t.contains("答案")
        || t.contains("解析")
        || t.contains('？')
        || t.contains('?')
        || t.contains("，")
        || t.contains('。')
        || t.contains("；")
        || t.contains(',')
        || t.contains(';')
    {
        return None;
    }
    let zh_num = |c: char| "一二三四五六七八九十".contains(c);
    let trim_sep = |s: &str| -> String {
        s.trim_start_matches([' ', '　', '、', '.', '．', ':', '：', '-', '—', '·'])
            .trim()
            .trim_end_matches(['：', ':', '。', '.', '、'])
            .trim()
            .to_string()
    };

    let name: String = if let Some(r) = t.strip_prefix('第') {
        let num: String = r.chars().take_while(|c| zh_num(*c) || c.is_ascii_digit()).collect();
        if num.is_empty() {
            return None;
        }
        let after = r[num.len()..].trim_start();
        let mut rest: Option<&str> = None;
        for unit in ["部分", "单元", "模块", "专题", "章", "节", "篇", "讲", "课"] {
            if let Some(x) = after.strip_prefix(unit) {
                rest = Some(x);
                break;
            }
        }
        let rest = rest?;
        if rest.trim().is_empty() {return Some(t.to_owned());}
        trim_sep(rest)
    } else if let Some(r) = t.strip_prefix('【').or_else(|| t.strip_prefix('〖')) {
        let e = r.find(['】', '〗'])?;
        if !r[e..].chars().skip(1).all(|c| c.is_whitespace()) {
            return None;
        }
        r[..e].trim().to_string()
    } else if let Some(r) = t.strip_prefix("单元").or_else(|| t.strip_prefix("模块")).or_else(|| t.strip_prefix("专题")) {
        let num: String = r.chars().take_while(|c| zh_num(*c) || c.is_ascii_digit()).collect();
        if num.is_empty() {
            return None;
        }
        trim_sep(&r[num.len()..])
    } else if let Some(r) = t.strip_prefix('（').or_else(|| t.strip_prefix('(')) {
        // （一）常识判断
        let num: String = r.chars().take_while(|c| zh_num(*c)).collect();
        if num.is_empty() || num.chars().count() > 3 {
            return None;
        }
        let after = &r[num.len()..];
        let close = after.strip_prefix('）').or_else(|| after.strip_prefix(')'))?;
        trim_sep(close)
    } else {
        // 一、常识判断 / 二. 数量关系
        let mut it = t.chars();
        let c0 = it.next()?;
        let after = it.as_str();
        if !zh_num(c0) {
            return None;
        }
        let sep = after.chars().next()?;
        if !matches!(sep, '、' | '.' | '．') {
            return None;
        }
        trim_sep(&after[sep.len_utf8()..])
    };

    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 20 {
        return None;
    }
    // 剩下的部分还要像标题：不能再以题号 / 选项开头
    if strip_question_number(&name).is_some() || option_split(&name).is_some() || keyword_split(&name).is_some() {
        return None;
    }
    Some(name)
}

fn parse_block(row_no: usize, lines: &[&str], inherited:Option<&str>) -> Option<RawFields> {
    let first = lines.iter().find(|l| !l.trim().is_empty())?;
    let mut rest_stem = strip_question_number(first).unwrap_or_else(|| first.trim().to_string());
    let mut raw = RawFields::new(row_no);

    // 开头的题型标记：如“（多选）下列……”“判断题：……”
    if let Some((t, stripped)) = strip_type_marker(&rest_stem) {
        raw.raw_type = t.to_string();
        rest_stem = stripped;
    }
    raw.stem = rest_stem.trim().to_string();
    let mut extended=matches!(normalize_qtype(&raw.raw_type).or(inherited),Some("reading"|"cloze"|"word_bank"|"listening"));

    let mut state = Field::Stem;
    let first_idx = lines.iter().position(|l| !l.trim().is_empty()).unwrap_or(0);
    for line in lines.iter().skip(first_idx + 1) {
        let t = line.trim();
        if t.is_empty() {
            if state == Field::Passage && !raw.passage.is_empty() {
                raw.passage.push('\n');
            }
            continue;
        }
        if let Some((kind, val)) = keyword_split(t) {
            match kind {
                "words" => {
                    if raw.raw_type.is_empty(){raw.raw_type="word_bank".to_owned();}
                    if val.is_empty(){state=Field::Stem;}
                    else if let Some(words)=split_inline_options(&val,true){
                        raw.options.extend(words.into_iter().map(|(key,text)|OptionItem{key,text}));
                        state=Field::Option(raw.options.len()-1);
                    } else {
                        raw.options.extend(crate::english::words(&val));
                        state=Field::Ignore;
                    }
                }
                "passage" => {
                    if raw.raw_type.is_empty() && inherited.is_none() {
                        raw.raw_type = "reading".to_owned();
                    }
                    extended = matches!(normalize_qtype(&raw.raw_type).or(inherited), Some("reading" | "cloze" | "listening"));
                    raw.passage = val;
                    state = Field::Passage;
                }
                "type" => {
                    raw.raw_type = val;
                    state = Field::Ignore;
                }
                "answer" => {
                    raw.raw_answer = val;
                    state = Field::Ignore;
                }
                "explanation" => {
                    raw.explanation = val;
                    state = Field::Explanation;
                }
                "knowledge" => {
                    raw.knowledge = val;
                    state = Field::Ignore;
                }
                "chapter" => {
                    raw.chapter = val;
                    state = Field::Ignore;
                }
                "difficulty" => {
                    raw.difficulty_raw = val;
                    state = Field::Ignore;
                }
                "tags" => {
                    raw.tags = val;
                    state = Field::Ignore;
                }
                "source" => {
                    raw.source = val;
                    state = Field::Ignore;
                }
                _ => {}
            }
            continue;
        }
        if matches!(state, Field::Stem | Field::Passage | Field::Option(_)) {
            if let Some((key, text)) = option_for(t,extended) {
                // 一行里塞了多个选项的情况（PDF / 网页复制常见）：A. 甲    B. 乙    C. 丙
                if let Some(multi) = split_inline_options(t,extended) {
                    for (k, tx) in multi {
                        raw.options.push(OptionItem { key: k, text: tx });
                    }
                } else {
                    raw.options.push(OptionItem { key, text });
                }
                state = Field::Option(raw.options.len() - 1);
                continue;
            }
        }
        match state {
            Field::Stem => {
                raw.stem.push('\n');
                raw.stem.push_str(t);
            }
            Field::Passage => {
                if !raw.passage.is_empty() {
                    raw.passage.push('\n');
                }
                raw.passage.push_str(t);
            }
            Field::Explanation => {
                raw.explanation.push('\n');
                raw.explanation.push_str(t);
            }
            Field::Option(i) => {
                if let Some(o) = raw.options.get_mut(i) {
                    o.text.push('\n');
                    o.text.push_str(t);
                }
            }
            Field::Ignore => {}
        }
    }

    Some(raw)
}

/// 去掉行首题号：“1.”“1、”“(1)”“第1题”“①”等
fn strip_question_number(line: &str) -> Option<String> {
    question_number(line).map(|(_,rest)|rest.to_owned())
}

/// 识别和剥离题号共用同一规则，保留前导零和圈号。
fn question_number(line:&str)->Option<(&str,&str)>{
    let t=line.trim();
    let ch=t.chars().next()?;
    fn tail(s:&str)->&str{s.trim_start_matches(['.','．','、',':','：',' ','　']).trim()}
    if ('①'..='⑳').contains(&ch){return Some((&t[..ch.len_utf8()],t[ch.len_utf8()..].trim()));}
    if let Some(r)=t.strip_prefix('第'){
        let n=r.bytes().take_while(|c|c.is_ascii_digit()||*c==b' ').count();
        let digits=r[..n].trim();
        if !digits.is_empty(){return Some((digits,tail(r[n..].trim_start().strip_prefix('题')?)));}
    }
    if let Some(r)=t.strip_prefix(['(','（']){
        let n=r.bytes().take_while(u8::is_ascii_digit).count();
        if n>0{return Some((&r[..n],tail(r[n..].strip_prefix([')','）'])?)));}
    }
    let n=t.bytes().take_while(u8::is_ascii_digit).count();
    if !(1..=4).contains(&n){return None;}
    let rest=t[n..].strip_prefix(['.','．','、',')','）',' ','\t','　'])?;
    Some((&t[..n],rest.trim()))
}

/// 识别并去掉开头的题型标记，返回 (题型原文, 剩余题干)
fn strip_type_marker(s: &str) -> Option<(&'static str, String)> {
    let t = s.trim_start();
    // 括号形式：（多选） / (单选) / 【判断】
    for (open, close) in [('（', '）'), ('(', ')'), ('【', '】'), ('[', ']')] {
        if let Some(r) = t.strip_prefix(open) {
            if let Some(pos) = r.find(close) {
                let inside = &r[..pos];
                if let Some(qt) = normalize_qtype(inside) {
                    return Some((qt, r[pos + close.len_utf8()..].trim_start().to_string()));
                }
            }
        }
    }
    // “判断题：”“单选题：”形式
    for kw in ["阅读理解","完形填空","选词填空","单选题", "多选题", "判断题", "填空题", "单选", "多选", "判断", "填空"] {
        if let Some(r) = t.strip_prefix(kw) {
            if let Some(rest) = r.strip_prefix('：').or_else(|| r.strip_prefix(':')) {
                if let Some(qt) = normalize_qtype(kw) {
                    return Some((qt, rest.trim_start().to_string()));
                }
            }
        }
    }
    None
}

/// 行首选项：“A. 内容”“A、内容”“A) 内容”“A 内容”
fn option_split(t: &str) -> Option<(String, String)> { option_for(t,false) }
fn option_for(t: &str, extended:bool) -> Option<(String, String)> {
    let mut chars = t.chars();
    let k = chars.next()?;
    if !k.is_ascii_alphabetic() || (!extended && k.to_ascii_uppercase()>'F') {
        return None;
    }
    let rest = chars.as_str();
    let mut rc = rest.chars();
    let sep = rc.next()?;
    if matches!(sep, '.' | '．' | '、' | ':' | '：' | ')' | '）') {
        let text = rc.as_str().trim();
        if text.is_empty() {
            return None;
        }
        return Some((k.to_ascii_uppercase().to_string(), text.to_string()));
    }
    if !extended && (sep == ' ' || sep == '\t' || sep == '　') {
        let text = rest.trim();
        if text.is_empty() {
            return None;
        }
        return Some((k.to_ascii_uppercase().to_string(), text.to_string()));
    }
    None
}

/// 一行里的多个选项：“A. 惊蛰    B. 小满    C. 白露    D. 霜降” → 拆成 4 个选项。
/// 至少要有 2 个按字母递增的标记，否则返回 None（按普通单选项处理）。
fn split_inline_options(t: &str, extended:bool) -> Option<Vec<(String, String)>> {
    let chars: Vec<(usize, char)> = t.char_indices().collect();
    let mut marks: Vec<(usize, char)> = Vec::new();
    for (ci, (bi, c)) in chars.iter().enumerate() {
        let up = c.to_ascii_uppercase();
        if !up.is_ascii_uppercase() || (!extended && up>'F') {
            continue;
        }
        let prev_ok = ci == 0 || chars[ci - 1].1.is_whitespace();
        if !prev_ok {
            continue;
        }
        let sep = matches!(chars.get(ci + 1).map(|x| x.1), Some('.') | Some('．') | Some('、') | Some(')') | Some('）') | Some(':') | Some('：'));
        if !sep {
            continue;
        }
        marks.push((*bi, up));
    }
    if marks.len() < 2 {
        return None;
    }
    for w in marks.windows(2) {
        if w[1].1 <= w[0].1 {
            return None;
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for (i, (bi, letter)) in marks.iter().enumerate() {
        let end = marks.get(i + 1).map(|m| m.0).unwrap_or(t.len());
        let rest = &t[bi + letter.len_utf8()..end];
        let text = rest.trim_start_matches(['.', '．', '、', ')', '）', ':', '：', ' ', '\t', '　']).trim();
        out.push((letter.to_string(), text.to_string()));
    }
    if out.iter().any(|(_, text)| text.is_empty()) {
        return None;
    }
    Some(out)
}

/// 关键字行：“答案：B”“【答案】B”“解析：……”等
fn keyword_split(t: &str) -> Option<(&'static str, String)> {
    let t = t.trim();
    let keys: [(&str, &'static str); 22] = [
        ("词库","words"),("备选词","words"),("阅读材料","passage"),("材料","passage"),("Passage","passage"),("Word Bank","words"),
        ("正确答案", "answer"),
        ("参考答案", "answer"),
        ("答案", "answer"),
        ("答案解析", "explanation"),
        ("解析", "explanation"),
        ("详解", "explanation"),
        ("分析", "explanation"),
        ("知识点", "knowledge"),
        ("考点", "knowledge"),
        ("章节", "chapter"),
        ("难度", "difficulty"),
        ("题型", "type"),
        ("类型", "type"),
        ("标签", "tags"),
        ("来源", "source"),
        ("出处", "source"),
    ];
    // 【答案】B 形式
    if let Some(r) = t.strip_prefix('【').or_else(|| t.strip_prefix('[')) {
        if let Some(pos) = r.find(['】', ']']) {
            let key = &r[..pos];
            if let Some((_, kind)) = keys.iter().find(|(k, _)| *k == key) {
                let close_len = r[pos..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                let rest = r[pos + close_len..].trim();
                return Some((kind, rest.trim_start_matches([':', '：', ' ', '\t', '　']).trim().to_string()));
            }
        }
    }
    for (k, kind) in keys.iter() {
        if let Some(rest) = t.strip_prefix(k) {
            if rest.is_empty() || rest.starts_with([':', '：', ' ', '\t', '　']) {
                let val = rest.trim_start_matches([':', '：', ' ', '\t', '　']).trim().to_string();
                return Some((kind, val));
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 预检与归一化
// ---------------------------------------------------------------------------

fn finalize(raw: RawFields) -> ParsedRow {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    // 先去掉抽取 Word 时加上的格式标记（⟪红⟫ 等），再统一校验
    let RawFields { row, raw_type, passage, stem, options, raw_answer, explanation, chapter, knowledge, difficulty_raw, tags, source } = raw;
    let stem = strip_marks(&stem);
    let mut options: Vec<OptionItem> = options
        .into_iter()
        .map(|o| OptionItem { key: strip_marks(&o.key).trim().to_string(), text: strip_marks(&o.text).trim().to_string() })
        .filter(|o| !o.text.is_empty())
        .map(|o| OptionItem { key: o.key.trim().to_uppercase(), text: o.text.trim().to_string() })
        .collect();
    options.sort_by(|a, b| a.key.cmp(&b.key));
    // 归一化沿用原有规则。先标出重号，避免表格重复列或文字中两个 A 选项无提示地合并。
    if let Some(pair)=options.windows(2).find(|p|p[0].key==p[1].key) {
        warnings.push(format!("选项编号 {} 重复，请对照原文检查各项。",pair[0].key));
    }
    if !matches!(normalize_qtype(&raw_type),Some("reading"|"cloze"|"word_bank"|"listening")) {
        options.dedup_by(|a,b|a.key==b.key);
    }

    let raw_answer = strip_marks(&raw_answer).trim().to_string();
    let raw_type = strip_marks(&raw_type).trim().to_string();
    let explanation = strip_marks(&explanation);
    let chapter = strip_marks(&chapter);
    let knowledge = strip_marks(&knowledge);
    let difficulty_raw = strip_marks(&difficulty_raw);
    let tags = strip_marks(&tags);
    let source = strip_marks(&source);
    let mut qtype = String::new();

    if raw_type.is_empty() {
        // 未写题型 → 推断
        if !options.is_empty() {
            qtype = if extract_letters(&raw_answer).len() > 1 { "multiple".into() } else { "single".into() };
        } else if normalize_judge(&raw_answer).is_some() && raw_answer.chars().count() <= 6 {
            qtype = "judge".into();
        } else if !raw_answer.is_empty() {
            qtype = "fill".into();
        } else {
            errors.push("无法判断题型：请在「题型」列填写 单选/多选/判断/填空/阅读理解/完形填空/选词填空/听力/翻译".into());
        }
    } else if let Some(t) = normalize_qtype(&raw_type) {
        qtype = t.to_string();
    } else {
        errors.push(format!("题型「{}」无法识别（支持 单选/多选/判断/填空/阅读理解/完形填空/选词填空/听力/翻译）", raw_type));
    }

    let stem=crate::english::pack(&qtype,&strip_marks(&passage),&stem);
    if qtype == "judge" {
        options.clear();
    }

    if crate::english::split(&qtype, &stem).1.is_empty() {
        errors.push("题干为空".into());
    }
    if (qtype == "single" || qtype == "multiple") && options.len() < 2 {
        errors.push("选择题至少需要 2 个选项".into());
    }

    let mut answer = String::new();
    if raw_answer.is_empty() {
        errors.push("答案为空".into());
    } else if !qtype.is_empty() {
        match normalize_answer(&qtype, &raw_answer, &options) {
            Ok(a) => answer = a,
            Err(e) => errors.push(e),
        }
    }

    if let Err(msg)=crate::english::validate(&qtype,&stem,&options,&answer){errors.push(msg);}
    // 难度：1–5 或 ★ 数量，缺省 3 星
    let mut difficulty = 3i64;
    let d = difficulty_raw.trim();
    if d.is_empty() {
        // 未填难度：默认 3 星，不打扰
    } else if let Ok(n) = d.parse::<f64>() {
        if (1.0..=5.0).contains(&n) {
            difficulty = n.round() as i64;
        } else {
            warnings.push(format!("难度「{}」超出 1–5，已默认 3 星", d));
        }
    } else {
        let stars = d.chars().filter(|c| *c == '★' || *c == '*' || *c == '⭐').count() as i64;
        if (1..=5).contains(&stars) {
            difficulty = stars;
        } else {
            warnings.push(format!("难度「{}」无法识别，已默认 3 星", d));
        }
    }

    let contains = |mark: &str| stem.contains(mark) || options.iter().any(|o| o.text.contains(mark))
        || answer.contains(mark) || explanation.contains(mark);
    if contains("【缺图】") {
        warnings.push("有图片未能识别。请对照原文，导入后可在题目详情补图。".into());
    }
    if contains("【公式】") {
        warnings.push("公式已转为文字，请对照原文核对上下标和符号。".into());
    }
    if explanation.trim().is_empty() {
        warnings.push("解析为空".into());
    }
    if qtype=="reading" && crate::english::split("reading",&stem).0.is_empty() {
        if chapter.trim().is_empty() && source.trim().is_empty() && !raw_type.contains("仔细阅读") {
            errors.push("请补充阅读原文，或注明可供对照的模块、教材页码。".into());
        }else{
            warnings.push("未附阅读原文，可配合教材练习或补充材料。".into());
        }
    }
    if knowledge.trim().is_empty() && (chapter.trim().is_empty() || crate::english::origin(&source,"原题号 ").is_empty()) {
        warnings.push("知识点为空".into());
    }

    let status = if !errors.is_empty() {
        "error"
    } else if !warnings.is_empty() {
        "warn"
    } else {
        "ok"
    }
    .to_string();

    let fingerprint = if status == "error" { String::new() } else { fingerprint(&qtype, &stem, &options, &answer) };

    ParsedRow {
        row,
        original_no:crate::english::origin(&source,"原题号 ").to_owned(),
        location:String::new(),
        qtype,
        raw_type,
        stem,
        options,
        answer,
        raw_answer,
        explanation: explanation.trim().to_string(),
        chapter: chapter.trim().to_string(),
        knowledge: knowledge.trim().to_string(),
        difficulty,
        tags: tags.trim().to_string(),
        source: source.trim().to_string(),
        errors,
        warnings,
        status,
        fingerprint,
    }
}

/// 把 AI 整理出的一道题转成统一的行结构，并复用同一套校验 / 归一化（答案格式、选项检查、警告等）
pub fn finalize_ai_row(row: usize, q: &crate::ai::AiQuestion) -> ParsedRow {
    let mut rf = RawFields::new(row);
    rf.raw_type = q.qtype.clone();
    rf.stem = q.stem.clone();
    rf.passage=q.passage.clone();
    rf.options = q.options.clone();
    rf.raw_answer = q.answer.clone();
    rf.explanation = q.explanation.clone();
    rf.chapter = q.chapter.clone();
    rf.knowledge = q.knowledge.clone();
    rf.difficulty_raw = q.difficulty.map(|d| d.to_string()).unwrap_or_default();
    rf.tags = q.tags.clone();
    rf.source = q.source.clone();
    let mut out = finalize(rf);
    if out.source.trim().is_empty() {
        out.source = "AI 识别".to_string();
    }
    out
}

/// 同一批里指纹相同的题，后面的标为“疑似重复”
pub fn mark_duplicates(rows: &mut [ParsedRow]) {
    let _=check_duplicates(rows);
}
fn check_duplicates(rows:&mut [ParsedRow])->Result<(),String>{
    let count=rows.len();
    let mut seen = HashMap::with_capacity(rows.len());
    for (i,r) in rows.iter_mut().enumerate() {
        if i%256==0 {crate::parse_progress::step("正在核对重复题目",i,count)?;}
        if r.status == "error" || r.fingerprint.is_empty() {
            continue;
        }
        if let Some(prev) = seen.get(r.fingerprint.as_str()) {
            r.warnings.push(format!("疑似与第 {} 行重复", prev));
            if r.status == "ok" {
                r.status = "warn".into();
            }
        } else {
            seen.insert(r.fingerprint.as_str(), r.row);
        }
    }
    crate::parse_progress::step("正在核对重复题目",count,count)
}

// ---------------------------------------------------------------------------
// 示例与模板
// ---------------------------------------------------------------------------

pub const SAMPLE_TEXT: &str = r#"1. 下列词语中，没有错别字的一项是（  ）
A. 迫不急待
B. 一如既往
C. 走头无路
D. 甘败下风
答案：B
解析：“迫不及待”“走投无路”“甘拜下风”都是常见易错写法，只有“一如既往”正确。
知识点：字形辨析
章节：言语理解

2. 下列句子中，没有语病的一项是（  ）
A. 为了防止这类事故不再发生，学校加强了安全教育
B. 通过这次活动，使同学们开阔了眼界
C. 他那和蔼可亲的面容，至今仍浮现在我的眼前
D. 能否坚持锻炼，是身体健康的重要保证
答案：C
解析：A 否定不当；B 缺主语；D 两面对一面。
知识点：病句辨析
章节：言语理解

3. （多选）下列属于我国古代四大发明的有（  ）
A. 造纸术
B. 指南针
C. 火药
D. 地动仪
答案：A,B,C
解析：四大发明是造纸术、印刷术、指南针和火药；地动仪是张衡发明的。
知识点：文化常识
章节：常识判断

4. 判断：光在真空中的传播速度约为每秒 30 万公里。
答案：对
解析：光在真空中的速度约为 3×10⁸ m/s，即每秒约 30 万公里。
知识点：物理常识
章节：常识判断

5. 一个数的 3 倍加上 5 等于 20，这个数是____。
答案：5
解析：设这个数为 x，则 3x + 5 = 20，解得 x = 5。
知识点：一元一次方程
章节：数量关系

6. 下列城市中，位于长江入海口的是（  ）
A. 南京
B. 武汉
C. 上海
D. 重庆
答案：C
解析：上海位于长江入海口。
章节：常识判断

7. 下列句子中，成语使用正确的一项是（  ）
A. 他学习刻苦，成绩总是差强人意
B. 这篇文章观点鲜明、论据充分，可谓不刊之论
C. 面对困难，我们要首当其冲
D. 他的演讲栩栩如生，赢得了阵阵掌声
答案：B
解析：“不刊之论”指不可修改的言论，形容言论精当，使用正确。“差强人意”是大体令人满意；“首当其冲”指最先受到攻击；“栩栩如生”形容形象逼真，不能形容演讲。
知识点：成语辨析
章节：言语理解

8. 下列词语中，没有错别字的一项是（  ）
A. 迫不急待
B. 一如既往
C. 走头无路
D. 甘败下风
答案：B
解析：与第 1 题重复，用于演示“疑似重复”提示。
知识点：字形辨析
章节：言语理解

9. 下列属于可再生能源的是（  ）
A. 煤炭
B. 石油
C. 风能
答案：D
解析：风能属于可再生能源。这道题的答案不在选项里，用于演示“阻断错误”。
知识点：能源常识

10. 我国最大的淡水湖是（  ）
A. 洞庭湖
B. 鄱阳湖
C. 太湖
D. 洪泽湖
解析：我国最大的淡水湖是鄱阳湖。这道题缺少答案，用于演示“阻断错误”。
知识点：地理常识
"#;

pub const SAMPLE_CSV: &str = r#"题型,题干,选项A,选项B,选项C,选项D,答案,解析,章节,知识点,难度
单选,我国的根本政治制度是（  ）,人民代表大会制度,多党合作和政治协商制度,民族区域自治制度,基层群众自治制度,A,人民代表大会制度是我国的根本政治制度。,政治常识,政治制度,2
多选,下列属于公民基本权利的有（  ）,选举权和被选举权,言论自由,受教育权,依法纳税,ABC,依法纳税是公民的基本义务，不是基本权利。,法律常识,公民权利,2
判断,《义勇军进行曲》是中华人民共和国的国歌。,,,,,对,1949 年《义勇军进行曲》被确定为代国歌，2004 年正式写入宪法。,文化常识,国歌,1
填空,我国现存最早的一部完整的农书是《____》。,,,,,齐民要术,北魏贾思勰所著《齐民要术》是我国现存最早的一部完整的农书。,文史常识,农书,2
"#;

pub const TEMPLATE_CSV: &str = "\u{feff}题型,题干,选项A,选项B,选项C,选项D,答案,解析,章节,知识点,难度,标签,来源
单选,示例：下列哪种动物属于哺乳动物？,鲸,鲨鱼,鳄鱼,企鹅,A,鲸用肺呼吸、胎生哺乳，属于哺乳动物。,生物常识,哺乳动物,2,,
多选,示例：下列属于质数的有？,2,3,4,9,AB,质数是只能被 1 和自身整除的大于 1 的自然数。,数学,质数,1,,
判断,示例：地球是太阳系中体积最大的行星。,,,,,错,太阳系中体积最大的行星是木星。,天文常识,太阳系,1,,
填空,示例：我国的首都是____。,,,,,北京,北京是中华人民共和国的首都。,地理常识,首都,1,,
";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_sample_parses_with_expected_status() {
        let rows = parse_content(SAMPLE_TEXT, None).unwrap();
        assert_eq!(rows.len(), 10);
        let ok = rows.iter().filter(|r| r.status == "ok").count();
        let warn = rows.iter().filter(|r| r.status == "warn").count();
        let err = rows.iter().filter(|r| r.status == "error").count();
        assert_eq!((ok, warn, err), (6, 2, 2), "{:?}", rows.iter().map(|r| (&r.status, &r.errors, &r.warnings)).collect::<Vec<_>>());
        // 第 3 题：多选，答案 A,B,C
        assert_eq!(rows[2].qtype, "multiple");
        assert_eq!(rows[2].answer, "A,B,C");
        assert_eq!(rows[2].options.len(), 4);
        // 第 4 题：判断
        assert_eq!(rows[3].qtype, "judge");
        assert_eq!(rows[3].answer, "对");
        // 第 5 题：填空
        assert_eq!(rows[4].qtype, "fill");
        assert_eq!(rows[4].answer, "5");
        // 第 9 题：答案不在选项中
        assert!(rows[8].errors.iter().any(|e| e.contains("不在选项中")));
        // 第 10 题：答案为空
        assert!(rows[9].errors.iter().any(|e| e == "答案为空"));
    }

    #[test]
    fn csv_sample_parses() {
        let rows = parse_content(SAMPLE_CSV, Some("csv")).unwrap();
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|r| r.status == "ok"), "{:?}", rows);
        assert_eq!(rows[0].qtype, "single");
        assert_eq!(rows[1].answer, "A,B,C");
        assert_eq!(rows[2].qtype, "judge");
        assert_eq!(rows[3].qtype, "fill");
    }

    #[test]
    fn template_parses() {
        let rows = parse_content(TEMPLATE_CSV, Some("csv")).unwrap();
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|r| r.status != "error"), "{:?}", rows);
    }

    #[test]
    fn table_with_preamble_title_is_detected() {
        // 模拟从 Word 里抽出来的内容：先有一行标题段落，再是制表符分隔的表格
        let text = "一、单项选择题\n\n题型\t题干\t选项A\t选项B\t答案\t解析\n单选\t1+1=?\t1\t2\tB\t基础算术\n多选\t偶数有\t2\t4\tA,B\t2 和 4 是偶数\n";
        assert_eq!(detect_format(text), "csv");
        let rows = parse_content(text, None).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].qtype, "single");
        assert_eq!(rows[0].answer, "B");
        assert_eq!(rows[1].qtype, "multiple");
    }

    #[test]
    fn inline_options_on_one_line() {
        let text = "1. 下列节气中，属于夏季的是（  ）\nA. 惊蛰    B. 小满    C. 白露    D. 霜降\n答案：B\n解析：小满在夏季。\n知识点：节气常识\n";
        let rows = parse_content(text, None).unwrap();
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r.status, "ok", "{:?}", r);
        assert_eq!(r.options.len(), 4);
        assert_eq!(r.options[1].key, "B");
        assert_eq!(r.options[1].text, "小满");
        assert_eq!(r.answer, "B");
    }

    #[test]
    fn strip_marks_removes_color_markers() {
        assert_eq!(strip_marks("答案：⟪红⟫错⟪/红⟫"), "答案：错");
        assert_eq!(strip_marks("《⟪下划线⟫齐民要术⟪/下划线⟫》"), "《齐民要术》");
        assert_eq!(strip_marks("⟪红⟫⟪高亮⟫对⟪/高亮⟫⟪/红⟫"), "对");
        assert_eq!(strip_marks("没有标记的文字"), "没有标记的文字");
        // 不完整的标记原样保留
        assert_eq!(strip_marks("a⟪红b"), "a⟪红b");
    }

    #[test]
    fn color_marks_and_headings_are_parsed() {
        let text = "第一章 言语理解\n1. 下列词语中，没有错别字的一项是（  ）\nA. 迫不急待\nB. 一如既往\n答案：⟪红⟫B⟪/红⟫\n解析：只有“一如既往”正确。\n知识点：字形辨析\n\n第二章 常识判断\n2. 判断：光年是时间单位。\n答案：⟪红⟫错⟪/红⟫\n解析：光年是长度单位。\n知识点：科技常识\n3. 我国现存最早的农书是《⟪下划线⟫齐民要术⟪/下划线⟫》。\n答案：齐民要术\n解析：北魏贾思勰所著。\n知识点：农书\n4. 我国的首都是____。\n答案：北京\n章节：地理常识\n解析：北京是我国的首都。\n知识点：首都\n";
        let rows = parse_content(text, None).unwrap();
        assert_eq!(rows.len(), 4, "{:?}", rows);
        // 第 1 题：答案去掉了标记，章节来自「第一章」标题行，解析没被后面的标题行污染
        assert_eq!(rows[0].status, "ok", "{:?}", rows[0]);
        assert_eq!(rows[0].answer, "B");
        assert_eq!(rows[0].chapter, "言语理解");
        assert_eq!(rows[0].explanation, "只有“一如既往”正确。");
        // 第 2 题：判断题答案「错」去掉了红字标记，章节来自「第二章」标题行
        assert_eq!(rows[1].qtype, "judge");
        assert_eq!(rows[1].answer, "错");
        assert_eq!(rows[1].chapter, "常识判断");
        // 第 3 题：题干里的下划线标记被去掉
        assert_eq!(rows[2].stem, "我国现存最早的农书是《齐民要术》。");
        assert_eq!(rows[2].qtype, "fill");
        // 第 4 题：题目自己写了「章节：」时以题目为准
        assert_eq!(rows[3].chapter, "地理常识");
        assert_eq!(rows[3].answer, "北京");
    }

    #[test]
    fn fill_without_blank_is_allowed() {
        // 填空题不一定有空位（整句默写、名词解释式填空）：不提醒、不算问题
        let text = "1. 我国的首都是北京。\n答案：北京\n解析：常识。\n知识点：首都\n";
        let rows = parse_content(text, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].qtype, "fill");
        assert_eq!(rows[0].status, "ok", "{:?}", rows[0].warnings);
        assert!(rows[0].warnings.is_empty(), "{:?}", rows[0].warnings);
        assert_eq!(rows[0].answer, "北京");
    }

    #[test]
    fn heading_lines_without_question_numbers() {
        // 没有题号的文档：单独成行的标题用来分章节，不会被当成一道题
        let text = "一、言语理解\n\n下列词语中没有错别字的是（ ）\n答案：一如既往\n解析：略。\n\n二、常识判断\n\n光年是长度单位。\n答案：对\n解析：略。\n";
        let rows = parse_content(text, None).unwrap();
        assert_eq!(rows.len(), 2, "{:?}", rows);
        assert_eq!(rows[0].chapter, "言语理解");
        assert_eq!(rows[1].chapter, "常识判断");
        assert_eq!(rows[1].qtype, "judge");
        assert_eq!(rows[1].answer, "对");
    }

    #[test]
    fn ai_row_reuses_validation() {
        use crate::ai::AiQuestion;
        let ok = finalize_ai_row(1, &AiQuestion { qtype: "单选题".into(), stem: "1+1=?".into(), options: vec![OptionItem { key: "A".into(), text: "1".into() }, OptionItem { key: "B".into(), text: "2".into() }], answer: "b".into(), explanation: "".into(), ..Default::default() });
        assert_eq!(ok.status, "warn"); // 解析为空 → 警告
        assert_eq!(ok.qtype, "single");
        assert_eq!(ok.answer, "B");
        assert_eq!(ok.source, "AI 识别");
        let bad = finalize_ai_row(2, &AiQuestion { qtype: "single".into(), stem: "答案不在选项".into(), options: vec![OptionItem { key: "A".into(), text: "1".into() }, OptionItem { key: "B".into(), text: "2".into() }], answer: "D".into(), ..Default::default() });
        assert_eq!(bad.status, "error");
        assert!(bad.errors.iter().any(|e| e.contains("不在选项中")));
        // 判断题：AI 给了选项也忽略
        let judge = finalize_ai_row(3, &AiQuestion { qtype: "judge".into(), stem: "光年是时间单位。".into(), options: vec![], answer: "错".into(), explanation: "光年是长度单位。".into(), knowledge: "科技常识".into(), ..Default::default() });
        assert_eq!(judge.status, "ok");
        assert!(judge.options.is_empty());
        // AI 万一照抄了格式标记 / 写成了「正确（√）」这类混合写法：标记去掉，答案照样归一化
        let marked = finalize_ai_row(4, &AiQuestion { qtype: "judge".into(), stem: "⟪高亮⟫光年是时间单位⟪/高亮⟫。".into(), answer: "⟪红⟫错误（×）⟪/红⟫".into(), explanation: "光年是长度单位。".into(), knowledge: "科技常识".into(), chapter: "科技常识".into(), ..Default::default() });
        assert_eq!(marked.status, "ok", "{:?}", marked);
        assert_eq!(marked.stem, "光年是时间单位。");
        assert_eq!(marked.answer, "错");
        assert_eq!(marked.chapter, "科技常识");
        // 填空题：题干带 ____ 且答案来自下划线文字
        let fill = finalize_ai_row(5, &AiQuestion { qtype: "fill".into(), stem: "我国现存最早的农书是《____》。".into(), answer: "齐民要术".into(), explanation: "北魏贾思勰所著。".into(), knowledge: "农书".into(), chapter: "文史常识".into(), ..Default::default() });
        assert_eq!(fill.status, "ok", "{:?}", fill);
        assert_eq!(fill.answer, "齐民要术");
    }
}
