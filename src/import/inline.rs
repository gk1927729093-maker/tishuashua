//! 答案随题的章节练习。题型标题和章节标题分别继承，答案必须能在题干或选项中定位。
use super::{normalize_qtype, strip_marks, strip_question_number, strip_type_marker, RawFields};

pub(super) fn category(line: &str) -> Option<&'static str> {
    if line.len() > 110 || !line.contains('题') { return None; }
    let label = line.trim_start_matches(|c: char| {
        c.is_whitespace() || "（(一二三四五六七八九十）)【、.．".contains(c)
    });
    let end = label.find('题')? + '题'.len_utf8();
    let suffix = &label[end..];
    if !suffix.chars().all(|c| c.is_whitespace() || c.is_ascii_digit() || "共道小题（()）】【：:，、".contains(c)) {
        return None;
    }
    normalize_qtype(&label[..end])
}

/// 只接受完整的、成对的标记，合并后的文本不能带答案内容。
fn answer_spans(s: &str, mark: &str, end: &str, gap: &str) -> Option<(String,Vec<String>)> {
    if !s.contains(mark) { return None; }
    let mut out = String::with_capacity(s.len());
    let mut values: Vec<String> = Vec::new();
    let mut remain = s;
    while let Some((before, tail)) = remain.split_once(mark) {
        let (value, rest) = tail.split_once(end)?;
        out.push_str(before);
        let value = strip_marks(value);
        let value = value.trim();
        if let Some(alt) = value.strip_prefix("【也可填").or_else(||value.strip_prefix("【亦可填"))
            .and_then(|a| a.strip_suffix('】')) {
            let last = values.last_mut()?;
            let alternative = alt.trim_start_matches([' ', '　', '：', ':']).trim();
            if !alternative.is_empty() {
                last.push('|');
                last.push_str(alternative);
            }
        } else if !value.is_empty() {
            values.push(value.to_owned());
            out.push_str(gap);
        }
        remain = rest;
    }
    if values.is_empty() {return None;}
    out.push_str(remain);
    Some((strip_marks(&out).trim().to_owned(), values))
}

fn option_letters(s: &str) -> Option<String> {
    let mut keys = String::new();
    for c in s.chars() {
        if ('A'..='F').contains(&c) {
            keys.push(c);
        } else if !c.is_whitespace() && !"，、,;；".contains(c) {
            return None;
        }
    }
    if keys.is_empty() || keys.len()>6 {return None;}
    Some(keys)
}

fn symbol_judge(s: &str) -> Option<&'static str> {
    match s.trim() {
        "对" | "正确" | "√" | "✓" | "✔" => Some("对"),
        "错" | "错误" | "×" | "✗" | "✘" => Some("错"),
        _ => None
    }
}

/// 支持「（AC）」「【对】」等紧邻题干的答案。多处存在候选时不盲猜。
fn bracketed_answer(stem: &str, choice: bool) -> Option<(String,String)> {
    let mut found = None;
    for (open,close) in [('（','）'), ('(',')'), ('【','】'), ('[',']')] {
        for (offset,_) in stem.match_indices(open) {
            let from = offset + open.len_utf8();
            let Some(end) = stem[from..].find(close).map(|n|from+n) else { continue };
            let value = stem[from..end].trim();
            if value.len() > 22 { continue; }
            let ans = if choice {
                option_letters(value)
            } else if stem[end+close.len_utf8()..].trim_matches(['。','.', ' ', '　']).is_empty() {
                symbol_judge(value).map(str::to_owned)
            } else { None };
            let Some(ans) = ans else {continue};
            if found.is_some() {return None;}
            let mut clean = stem.to_owned();
            if choice { clean.replace_range(from..end, "　"); }
            else { clean.replace_range(offset..end+close.len_utf8(), ""); }
            found = Some((clean.trim().to_owned(),ans));
        }
    }
    found
}

pub(super) fn resolve(raw: &mut RawFields, marked: &str) {
    if !raw.raw_answer.is_empty() || raw.stem.is_empty() { return; }
    let kind = normalize_qtype(&raw.raw_type);
    let choice = !raw.options.is_empty() && !matches!(kind,Some("fill"|"judge"));
    if kind == Some("fill") || (kind.is_none() && !choice && marked.contains("⟪答案⟫")) {
        let without_number = strip_question_number(marked).unwrap_or_else(||marked.to_owned());
        let untyped = strip_type_marker(&without_number).map(|(_,s)|s).unwrap_or(without_number);
        let text = if let Some((first, more)) = raw.stem.split_once('\n') {
            if strip_marks(&untyped).trim() != first.trim() {return;}
            format!("{}\n{}",untyped,more)
        } else {untyped};
        for (mark,close) in [("⟪答案⟫","⟪/答案⟫"), ("⟪高亮⟫","⟪/高亮⟫"), ("⟪红⟫","⟪/红⟫"), ("⟪彩⟫","⟪/彩⟫")] {
            if let Some((clean,values))=answer_spans(&text,mark,close,"____"){
                if kind.is_none() && values.len()==1 && symbol_judge(values[0].trim_matches(['【','】'])).is_some(){
                    break;
                }
                raw.raw_type = "fill".into();
                raw.raw_answer = values.join(";");
                raw.stem = clean;
                return;
            }
        }
        if kind == Some("fill") {return;}
    }
    if choice && marked.contains("⟪答案⟫") {
        let unnumbered = strip_question_number(marked).unwrap_or_else(||marked.to_string());
        let untyped = strip_type_marker(&unnumbered).map(|(_,s)|s).unwrap_or(unnumbered);
        if let Some((mut clean, values)) = answer_spans(&untyped,"⟪答案⟫","⟪/答案⟫","　") {
            let joined = values.concat();
            // 组合选择题有时把①、②分别写在两处括号中，按选项内容还原一个选项字母。
            let matched = option_letters(&joined).or_else(||{
                let mut candidates = raw.options.iter().filter(|o|o.text.chars().filter(|c|!c.is_whitespace()).eq(joined.chars()));
                let only = candidates.next()?;
                candidates.next().is_none().then(||only.key.clone())
            });
            if let Some(answer) = matched {
                if let Some((_,more)) = raw.stem.split_once('\n') {
                    clean.push('\n');clean.push_str(more);
                }
                raw.stem = clean;
                raw.raw_answer = answer;
                return;
            }
        }
    }
    if let Some((clean,answer))=bracketed_answer(&raw.stem,choice) {
        if choice && !answer.chars().all(|c|raw.options.iter().any(|o|o.key.starts_with(c))) { return; }
        raw.stem = clean;
        raw.raw_answer = answer;
        if !choice {raw.raw_type="judge".into();}
    }
}

#[cfg(test)]
mod tests {
    use super::super::parse_text;
    use crate::question::grade;

    #[test]
    fn mixed_sections_keep_chapters_and_hide_answers() {
        let rows = parse_text("目录\n第一章 练习\t3\n导言\n一、单选题\n\
            1. 问题（A）。\nA. 甲\nB. 乙\n\
            二、多选题\n2. 多选（A、C）。\nA. 红\nB. 蓝\nC. 绿\n\
            第一章 练习\n三、填空题\n\
            1. 首先填⟪答案⟫全名⟪/答案⟫ ⟪答案⟫【也可填：简称】⟪/答案⟫，再填⟪答案⟫乙⟪/答案⟫。\n\
            四、判断题\n2. 这是一道判断题。【对】\n");
        assert_eq!(rows.len(), 4, "{rows:?}");
        assert!(rows.iter().all(|r| r.is_importable()), "{rows:?}");
        assert_eq!(rows[0].chapter, "导言");
        assert_eq!(rows[0].answer, "A");
        assert!(!rows[0].stem.contains("（A）"));
        assert_eq!(rows[1].qtype, "multiple");
        assert_eq!(rows[1].answer, "A,C");
        assert_eq!(rows[2].answer, "全名|简称;乙");
        assert_eq!(rows[2].stem.matches("____").count(), 2);
        assert!(!rows[2].stem.contains("简称"));
        assert!(grade("fill", &rows[2].answer, "简称;乙"));
        assert!(!grade("fill", &rows[2].answer, "乙;简称"));
        assert_eq!(rows[3].chapter, "练习");
        assert_eq!(rows[3].answer, "对");
        assert!(!rows[3].stem.contains("【对】"));
    }

    #[test]
    fn circled_answer_requires_a_unique_matching_option() {
        let rows = parse_text("单选题\n1. 左（⟪答案⟫①⟪/答案⟫），右（⟪答案⟫②⟪/答案⟫）。\nA. ①②\nB. ③④\n\
            2. 这道题有两个候选（A）（B）。\nA. 甲\nB. 乙\n\
            3. 选项超出范围（F）。\nA. 甲\nB. 乙");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].answer, "A", "{rows:?}");
        assert!(!rows[0].stem.contains('①'));
        assert!(!rows[1].is_importable());
        assert!(!rows[2].is_importable());
    }
}
