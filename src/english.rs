//! 阅读和完形共用材料。题干中保留分隔行，旧备份、分享和指纹可原样带走材料。
use crate::models::OptionItem;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub const SEP: &str = "\n\n【问题】\n";

pub fn is_group(kind: &str) -> bool {
    matches!(kind, "reading" | "cloze" | "listening")
}

// 仅把导入时生成的题号、教材页码提供给答题页，不外带题源中的其他内容。
pub fn origin<'a>(source: &'a str, prefix: &str) -> &'a str {
    source
        .rsplit(" · ")
        .find_map(|s| s.strip_prefix(prefix))
        .filter(|v| {
            v.len() <= 42
                && v.chars()
                    .all(|c| c.is_ascii_digit() || " ～~.、,，—–-至页第题翻译".contains(c))
        })
        .unwrap_or("")
}

pub fn split<'a>(kind: &str, text: &'a str) -> (&'a str, &'a str) {
    if is_group(kind) || kind == "word_bank" {
        if let Some((article, item)) = text.rsplit_once(SEP) {
            return (article, item);
        }
    }
    ("", text)
}

pub fn article<'a>(kind:&str,text:&'a str,chapter:&'a str)->&'a str {
    let passage=split(kind,text).0;
    if passage.is_empty() && matches!(kind,"reading"|"listening"|"word_bank"){chapter}else{passage}
}

pub fn pack(kind: &str, passage: &str, stem: &str) -> String {
    if is_group(kind) || kind == "word_bank" {
        // 空题干也保留原文，预检修正时可直接补题干。先拆再去空白，避免重验时裁掉分隔行。
        let (previous, item) = split(kind, stem);
        let article = if passage.trim().is_empty() {
            previous
        } else {
            passage
        }
        .trim();
        if !article.is_empty() {
            let question = if kind == "word_bank" {
                numbered_gaps(item.trim())
            } else {
                item.trim().to_owned()
            };
            return format!("{article}{SEP}{question}");
        }
    }
    if kind == "word_bank" {
        return numbered_gaps(stem.trim());
    }
    stem.trim().to_owned()
}

// 词库支持逐项换行或竖线分隔，保留 get up 等多词短语。
pub fn words(s: &str) -> Vec<OptionItem> {
    s.split(['|', '｜', '\n', '；', ';'])
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .enumerate()
        .map(|(i, t)| {
            let mut chars = t.chars();
            let first = chars.next().unwrap_or_default();
            let rest = chars.as_str();
            if first.is_ascii_alphabetic()
                && rest.starts_with(['.', '、', '．', ')', '）', ':', '：'])
            {
                OptionItem {
                    key: first.to_ascii_uppercase().to_string(),
                    text: rest.chars().skip(1).collect::<String>().trim().to_owned(),
                }
            } else {
                OptionItem {
                    key: if i < 26 {
                        char::from(b'A' + i as u8).to_string()
                    } else {
                        format!("{}", i + 1)
                    },
                    text: t.to_owned(),
                }
            }
        })
        .collect()
}

// 四六级原卷常见 __26__、__(26)__ 和（26）。保留原编号，避免同一空被拆成两空。
fn numbered_gaps(text: &str) -> String {
    let mut rest = text;
    let mut normalized = String::with_capacity(text.len());
    while let Some(pos) = rest.find(['_', '＿']) {
        normalized.push_str(&rest[..pos]);
        let at = &rest[pos..];
        let after = at.trim_start_matches(['_', '＿']);
        let clean = after.trim_start_matches([' ', '\t']);
        let bracket = match clean.chars().next() {
            Some('(') => Some(')'),
            Some('（') => Some('）'),
            Some('[') => Some(']'),
            _ => None,
        };
        let body = if bracket.is_some() {
            &clean[clean.chars().next().unwrap().len_utf8()..]
        } else {
            clean
        };
        let n = body.bytes().take_while(u8::is_ascii_digit).count();
        let suffix = if let Some(b) = bracket {
            body[n..].strip_prefix(b)
        } else {
            Some(&body[n..])
        };
        let suffix = suffix.unwrap_or("").trim_start_matches([' ', '\t']);
        if (1..=3).contains(&n) && suffix.starts_with(['_', '＿']) {
            normalized.push_str(&format!("[{}]", &body[..n]));
            rest = suffix.trim_start_matches(['_', '＿']);
        } else {
            normalized.push_str(&at[..at.len() - after.len()]);
            rest = after;
        }
    }
    normalized.push_str(rest);
    if normalized.contains("__") || normalized.contains("＿＿") || normalized.contains('[') {
        return normalized;
    }
    let mut result = String::with_capacity(normalized.len());
    let mut rest = normalized.as_str();
    while let Some(pos) = rest.find(['(', '（']) {
        result.push_str(&rest[..pos]);
        let open = rest[pos..].chars().next().unwrap();
        let after = &rest[pos + open.len_utf8()..];
        let n = after.bytes().take_while(u8::is_ascii_digit).count();
        if (1..=3).contains(&n) && after[n..].starts_with([')', '）']) {
            result.push_str(&format!("[{}]", &after[..n]));
            rest = after[n..].trim_start_matches([')', '）']);
        } else {
            result.push(open);
            rest = after;
        }
    }
    result.push_str(rest);
    result
}

// 一个连续下划线段表示一空。没有下划线时识别 [1]、[26] 等数字占位符。
pub fn gaps(text: &str) -> usize {
    let mut count = 0;
    let mut run = 0usize;
    for c in text.chars() {
        if c == '_' || c == '＿' {
            run += 1;
            if run == 2 {
                count += 1;
            }
        } else {
            run = 0;
        }
    }
    if count > 0 {
        return count;
    }
    text.split('[')
        .skip(1)
        .filter(|part| {
            part.split_once(']')
                .is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        })
        .count()
}

pub fn validate(
    kind: &str,
    stem: &str,
    options: &[OptionItem],
    answer: &str,
) -> Result<(), String> {
    if kind == "translation" && !options.is_empty() {
        return Err("翻译题不应包含选择项，请核对题型和表头。".into());
    }
    if !matches!(kind, "word_bank" | "reading" | "cloze" | "listening") {
        return Ok(());
    }
    if options.len() < 2 || options.len() > 26 {
        return Err("请提供 2 至 26 个选项或备选词。".into());
    }
    let mut keys = HashSet::new();
    if options.iter().any(|o| {
        o.key.len() != 1
            || !o.key.as_bytes()[0].is_ascii_uppercase()
            || !keys.insert(&o.key)
            || o.text.trim().is_empty()
    }) {
        return Err("选项编号需使用 A 至 Z，不能重复或留空。".into());
    }
    if is_group(kind) {
        let (article, question) = split(kind, stem);
        if question.trim().is_empty() || (kind == "cloze" && article.trim().is_empty()) {
            return Err("请补充小题题干，完形填空还需附上材料。".into());
        }
    } else {
        let size = gaps(split(kind, stem).1);
        if size == 0 {
            return Err("请用 ___ 或 [1] 标出选词填空的位置。".into());
        }
        if size > options.len() {
            return Err("备选词少于空格数量，每个词只能使用一次。".into());
        }
        if !answer.is_empty() && answer.split(';').count() != size {
            return Err(format!("题干有 {size} 个空，请按顺序给出相同数量的答案。"));
        }
    }
    Ok(())
}

pub fn key(raw: &str, options: &[OptionItem]) -> Result<String, String> {
    fn simple(s: &str) -> String {
        s.nfkc()
            .collect::<String>()
            .trim_matches(|c: char| c.is_whitespace() || ".。".contains(c))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    }
    let normalized = raw.nfkc().collect::<String>();
    let raw = normalized.trim();
    let letter = raw.trim_matches(['(', ')', '[', ']', '.', '、']).trim();
    if letter.len() == 1
        && letter.as_bytes()[0].is_ascii_alphabetic()
        && options.iter().any(|o| o.key.eq_ignore_ascii_case(letter))
    {
        return Ok(letter.to_ascii_uppercase());
    }
    let clean = simple(raw);
    let mut direct = options.iter().filter(|o| simple(&o.text) == clean);
    if let (Some(found), None) = (direct.next(), direct.next()) {
        return Ok(found.key.clone());
    }
    // 接受 J. maintain、(J) maintain 等写法。编号和文本必须同时对上，错位不能自动猜。
    let labelled = raw.trim_start_matches(['(', '[']).trim_start();
    if let Some(c) = labelled.chars().next().filter(char::is_ascii_alphabetic) {
        let suffix = &labelled[1..];
        if suffix.starts_with(|x: char| x.is_whitespace() || ".、:)]".contains(x)) {
            let text =
                suffix.trim_start_matches(|x: char| x.is_whitespace() || ".、:)]".contains(x));
            if let Some(o) = options
                .iter()
                .find(|o| o.key.eq_ignore_ascii_case(&c.to_string()))
            {
                if !text.is_empty() && simple(&o.text) == simple(text) {
                    return Ok(o.key.clone());
                }
                if !text.is_empty() {
                    return Err(format!("答案编号 {} 与选项文字不一致，请核对。", o.key));
                }
            }
        }
    }
    Err("答案需对应唯一的备选项，请填写选项字母。".into())
}

pub fn word_answer(raw: &str, options: &[OptionItem]) -> Result<String, String> {
    if let Ok(one) = key(raw, options) {
        return Ok(one);
    }
    let tokens: Vec<_> = raw
        .split([';', '；', ',', '，', '、', '|', '｜', '\n'])
        .collect();
    let mut result = Vec::new();
    if tokens.len() == 1
        && key(raw, options).is_err()
        && raw
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_whitespace())
    {
        for c in raw.chars().filter(|c| !c.is_whitespace()) {
            result.push(key(&c.to_string(), options)?);
        }
    } else {
        for token in tokens {
            result.push(key(token, options)?);
        }
    }
    if result.iter().collect::<HashSet<_>>().len() != result.len() {
        return Err("同一备选词不能重复使用。".into());
    }
    Ok(result.join(";"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn period_paper_accepts_labelled_words_without_guessing() {
        let options =
            words("find|walk|song|tall|bright|now|from|into|row|change|make|city|near|sunny|climb");
        for raw in [
            "J",
            "j.",
            "Ｊ．ｃｈａｎｇｅ",
            "(J) change",
            "J. change",
            "change",
        ] {
            assert_eq!(word_answer(raw, &options).unwrap(), "J");
        }
        for raw in ["J. changes", "A. change", "P. change", "nothing"] {
            assert!(word_answer(raw, &options).is_err());
        }
        let duplicate = words("a|twice|twice");
        assert!(key("twice", &duplicate).is_err());
        assert_eq!(key("C. twice", &duplicate).unwrap(), "C");
    }
    #[test]
    fn period_paper_preserves_source_and_translation() {
        let rows=crate::import::parse_content(concat!(
            "序号,模块,题型,教材页码,题号,题干,选项A,选项B,答案,解析\n",
            "1,正卷听力,听力短文（四选一）,19-20,16,What?,Rain,Sun,B,说明\n",
            "2,第一篇,仔细阅读（四选一）,25,46,Who?,Ann,May,A,说明\n",
            "3,第四部分,汉译英（段落翻译）,—,翻译,下雨了。,,,\"It rained; now, it is sunny.\",说明\n",
            "4,第五部分,不明类型,26,47,What?,Rain,Sun,B,说明\n",
        ),None).unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(
            (&*rows[0].qtype, &*rows[0].chapter),
            ("listening", "正卷听力")
        );
        assert_eq!(origin(&rows[0].source, "教材页码 "), "19-20");
        assert_eq!(origin(&rows[0].source, "原题号 "), "16");
        assert_eq!(origin(&rows[0].source, "序号 "), "1");
        assert!(rows[0].is_importable());
        assert_eq!(rows[1].qtype, "reading");
        assert!(
            rows[1].is_importable() && rows[1].warnings.iter().any(|s| s.contains("未附阅读原文"))
        );
        assert_eq!(rows[2].qtype, "translation");
        assert_eq!(rows[2].answer, "It rained; now, it is sunny.");
        assert!(rows[2].is_importable());
        assert!(!rows[3].is_importable());
    }
    #[test]
    fn ordered_blanks_support_long_lists_and_phrases() {
        let opts=words("today|was|go home|away|different|especially|visit|cup|morning|travels|always|rain|above|early|reach");
        let a = word_answer("O；C;H", &opts).unwrap();
        assert_eq!(a, "O;C;H");
        assert_eq!(
            numbered_gaps("Try __26__ and ___(27)___ ."),
            "Try [26] and [27] ."
        );
        assert_eq!(numbered_gaps("Try （26） and (27)."), "Try [26] and [27].");
        assert_eq!(word_answer("OCH", &opts).unwrap(), a);
        let pasted=crate::import::parse_text("【选词填空】\n1. I ___ a ___ day.\n词库：\nA) day B) is C) had D) longer E) went F) before\nG) often H) good\n答案：CH");
        assert_eq!(pasted[0].options.len(), 8);
        assert_eq!(pasted[0].answer, "C;H");
        assert!(pasted[0].is_importable());
        assert_eq!(word_answer("reach, go home, cup", &opts).unwrap(), a);
        assert!(word_answer("A;A", &opts).is_err());
        assert!(validate("word_bank", "a ___ b ___", &opts, &a).is_err());
        assert!(validate("word_bank", "[26] and [27] plus [28]", &opts, &a).is_ok());
        assert!(crate::question::grade("word_bank", &a, "o;c;H"));
        assert!(!crate::question::grade("word_bank", &a, "C;O;H"));
        assert!(!crate::question::grade("word_bank", &a, "O;;H"));
    }
}

#[cfg(test)]
mod import_tests {
    use super::split;
    use crate::import::{detect_format, finalize_ai_row, parse_content, parse_text};

    #[test]
    fn prose_with_commas_is_not_a_table_header() {
        let article = "The school system, for example, changed.\nOne question, however, remained.";
        let text = format!(
            "【阅读理解】\n{article}\n1. What changed?\nA. The school system\nB. The road\n答案：A"
        );
        assert_eq!(detect_format(&text), "text");
        let rows = parse_content(&text, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].is_importable());
        assert_eq!(split("reading", &rows[0].stem), (article, "What changed?"));

        for table in [
            "\"Type\",\"Question\",\"Answer\"\njudge,Changed,true",
            "题型\t题干\t答案\n判断\t有变化\t对",
        ] {
            let text = format!("{article}\n{table}");
            assert_eq!(detect_format(&text), "csv");
            let rows = parse_content(&text, None).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].answer, "对");
        }
    }

    #[test]
    fn numeric_paragraphs_stay_with_every_question() {
        let article =
            "The survey started in June.\n2024 was much warmer.\n3.5 million people took part.";
        for (heading, kind) in [("【阅读理解】", "reading"), ("【完形填空】", "cloze")]
        {
            let text = format!("{heading}\n{article}\n1. Which year?\nA. 2024\nB. 2025\n答案：A\n2. Which month?\nA. January\nB. June\n答案：B");
            let rows = parse_content(&text, None).unwrap();
            assert_eq!(rows.len(), 2);
            for row in &rows {
                assert!(row.is_importable(), "{:?}", row.errors);
                assert_eq!(split(kind, &row.stem).0, article);
                assert_eq!(row.options.len(), 2);
            }
        }
        let bad = parse_text("【阅读理解】\nThe day was warm.\n1834 choose one\nA. Sunny\n答案：A\n1835. Which day?\nA. Monday\nB. Friday\n答案：B");
        assert_eq!(bad.len(), 2);
        assert!(!bad[0].is_importable());
        assert_eq!(bad[0].options[0].text, "Sunny");
        assert_eq!(split("reading", &bad[1].stem).0, "The day was warm.");
    }

    #[test]
    fn missing_stem_keeps_the_article_and_options_for_correction() {
        let rows = parse_content("题型,材料,题干,A,B,答案\n阅读理解,The sun rose.,,Yes,No,A\n阅读理解,,When?,Morning,Night,A", None).unwrap();
        let bad = &rows[0];
        assert!(!bad.is_importable());
        assert!(bad.errors.iter().any(|e| e == "题干为空"));
        let (article, item) = split("reading", &bad.stem);
        assert_eq!((article, item), ("The sun rose.", ""));
        assert_eq!(bad.options.len(), 2);
        assert_eq!(bad.options[1].text, "No");
        assert_eq!(split("reading", &rows[1].stem), (article, "When?"));

        let mut edit = crate::ai::AiQuestion {
            qtype: bad.qtype.clone(),
            stem: bad.stem.clone(),
            options: bad.options.clone(),
            answer: bad.answer.clone(),
            ..Default::default()
        };
        let again = finalize_ai_row(bad.row, &edit);
        assert!(!again.is_importable());
        assert_eq!(again.stem, bad.stem);
        edit.passage = article.to_string();
        edit.stem = "Did the sun rise?".to_string();
        let fixed = finalize_ai_row(bad.row, &edit);
        assert!(fixed.is_importable());
        assert_eq!(
            split("reading", &fixed.stem),
            (article, "Did the sun rise?")
        );
        assert_eq!(fixed.options, bad.options);
        assert_eq!(fixed.answer, "A");
    }

    #[test]
    fn passage_inside_a_question_ends_at_its_options() {
        let rows = parse_text(
            "1. 【阅读理解】What changed?\n材料：The weather changed.\nA. Weather\nB. Road\n答案：A\n\
             2. 【完形填空】Which word fits [1]?\n阅读材料：\nA dog came in.\n\nIt [1] down.\nA. sat B. sit\n答案：A\n\
             3. What was open?\nPassage: A door was open.\nA. Window\nG. Door\n答案：G",
        );
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert!(row.is_importable(), "{:?}", row.errors);
            assert_eq!(row.options.len(), 2);
        }
        assert_eq!(
            split("reading", &rows[0].stem),
            ("The weather changed.", "What changed?")
        );
        assert_eq!(rows[0].options[0].text, "Weather");
        assert_eq!(
            split("cloze", &rows[1].stem).0,
            "A dog came in.\n\nIt [1] down."
        );
        assert_eq!(rows[1].options[1].text, "sit");
        assert_eq!(rows[2].qtype, "reading");
        assert_eq!(rows[2].answer, "G");
    }

    #[test]
    fn bundled_english_template_and_roundtrip() {
        let rows = parse_content(include_str!("../samples/英语专项练习.csv"), None).unwrap();
        assert_eq!(rows.len(), 8);
        for row in &rows {
            assert!(row.is_importable(), "{:?}", row.errors);
        }
        assert_eq!(
            split("reading", &rows[0].stem).0,
            split("reading", &rows[2].stem).0
        );
        assert_eq!(rows[3].answer, "D;B;A");
        assert_eq!(
            split("cloze", &rows[7].stem).1,
            "Which word best fits gap [3]?"
        );
    }

    #[test]
    fn docx_and_pasted_groups_keep_passage_and_words() {
        let rows=parse_text("【阅读理解】\nThe sun rose.\nIt was warm.\n1. Was it warm?\nA. Yes\nB. No\n答案：A\n2. What rose?\nA. Moon\nB. Sun\n答案：B\n【选词填空】\n3. It ___ a nice ___ .\n词库：day|is|night\n答案：B;A");
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert!(row.is_importable(), "{:?}", row.errors);
        }
        assert_eq!(
            split("reading", &rows[1].stem).0,
            "The sun rose.\nIt was warm."
        );
        assert_eq!(rows[2].qtype, "word_bank");
        let bad = parse_content(
            "题型,材料,题干,A,B,答案\n阅读理解,,question,a,b,A\n选词填空,,___ ___,a,b,A\n",
            None,
        )
        .unwrap();
        assert!(bad.iter().all(|r| !r.is_importable()));
    }
}

// 随机练习与组卷都按材料抽取，保留同一篇内的小题顺序。
// 恰好截到长文章时从随机小题开始，严格遵守本次指定题数。
#[cfg(test)]
pub fn shuffled<'a, T: Copy>(
    source: impl Iterator<Item = (T, &'a str, &'a str)>,
    count: usize,
) -> Vec<T> {
    shuffled_by_chapter(
        source.map(|(item, kind, text)| (item, kind, text, "", 0)),
        count,
    )
}

// 不同试卷可能复用相同的听力小节说明。没有原文时按题库和章节归组，不拼接虚构材料。
pub fn shuffled_by_chapter<'a, T: Copy>(
    source: impl Iterator<Item = (T, &'a str, &'a str, &'a str, i64)>,
    count: usize,
) -> Vec<T> {
    use rand::{seq::SliceRandom, Rng};
    let mut rng = rand::thread_rng();
    let mut by_article = std::collections::HashMap::new();
    let mut units = Vec::new();
    let mut singles = Vec::new();
    for (item, kind, text, chapter, bank) in source {
        let article = article(kind,text,chapter);
        if article.is_empty() {
            singles.push(item);
            continue;
        }
        let pos = *by_article
            .entry((bank, kind, chapter, article))
            .or_insert_with(|| {
                units.push(Vec::<T>::new());
                units.len() - 1
            });
        units[pos].push(item);
    }
    if units.is_empty() {
        singles.shuffle(&mut rng);
        singles.truncate(count);
        return singles;
    }
    let mut order: Vec<_> = (0..units.len() + singles.len()).collect();
    order.shuffle(&mut rng);
    let mut out = Vec::with_capacity(count.min(order.len()));
    for i in order {
        let remaining = count.saturating_sub(out.len());
        if remaining == 0 {
            break;
        }
        if i >= units.len() {
            out.push(singles[i - units.len()]);
        } else {
            let group = &units[i];
            let n = remaining.min(group.len());
            let start = rng.gen_range(0..=group.len() - n);
            out.extend_from_slice(&group[start..start + n]);
        }
    }
    out
}

#[cfg(test)]
#[test]
fn random_sets_keep_passages_together() {
    let rows =
        crate::import::parse_content(include_str!("../samples/英语专项练习.csv"), None).unwrap();
    for n in 0..=8 {
        for _ in 0..10 {
            let order = shuffled(
                rows.iter()
                    .enumerate()
                    .map(|(i, r)| (i, r.qtype.as_str(), r.stem.as_str())),
                n,
            );
            assert_eq!(order.len(), n);
            assert_eq!(order.iter().collect::<HashSet<_>>().len(), n);
            for group in [0..3, 5..8] {
                let pos: Vec<_> = order
                    .iter()
                    .enumerate()
                    .filter(|(_, i)| group.contains(*i))
                    .collect();
                assert!(pos
                    .windows(2)
                    .all(|pair| pair[1].0 == pair[0].0 + 1 && *pair[1].1 == *pair[0].1 + 1));
            }
        }
    }
}
