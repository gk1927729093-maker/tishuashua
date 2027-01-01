//! 题型归一化、答案解析、判分与题目指纹

use crate::models::OptionItem;
use unicode_normalization::UnicodeNormalization;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// 把各种写法（单选/单选题/single/…）归一化成内部题型
pub fn normalize_qtype(s: &str) -> Option<&'static str> {
    let name: String = s.nfkc().collect();
    let t: String = name
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !"题（）()[]【】".contains(*c))
        .collect();
    match t.as_str() {
        "单选" | "单项选择" | "选择" | "single" | "singlechoice" | "radio" => Some("single"),
        "多选" | "多项选择" | "不定项" | "不定项选择" | "multiple" | "multiplechoice" | "checkbox" => {
            Some("multiple")
        }
        "判断" | "judge" | "judgement" | "truefalse" | "tf" | "对错" => Some("judge"),
        "填空" | "fill" | "blank" | "fillblank" => Some("fill"),
        "阅读理解" | "英语阅读理解" | "阅读" | "仔细阅读" | "阅读选择" | "reading" | "readingcomprehension" => Some("reading"),
        "听力" | "听力理解" | "听力短文" | "短文听力" | "听力选择" | "听力对话" | "短对话" | "长对话" | "listening" | "listeningcomprehension" => Some("listening"),
        "汉译英" | "中译英" | "英译汉" | "英译中" | "翻译" | "段落翻译" | "句子翻译" | "翻译段落" | "translation" | "paragraphtranslation"
        | "汉译英段落翻译" | "英译汉段落翻译" | "中译英段落翻译" | "英译中段落翻译" | "段落翻译汉译英" | "段落翻译英译汉" => Some("translation"),
        "完形填空" | "完形" | "cloze" | "clozetest" => Some("cloze"),
        "选词填空" | "选词" | "词库填空" | "十五选十" | "15选10" | "选词填空十五选十" | "选词填空15选10" | "完形填空15选10" | "完形填空十五选十" | "wordbank" | "word_bank" | "word-bank" => Some("word_bank"),
        "四选一" | "4选1" | "四选一单选" => Some("single"),
        _ => {
            // 只去掉明确的题型说明，避免把未知的多选或主观题猜成单选。
            for suffix in ["四选一","4选1","四选1","单项选择","单选","单选型"] {
                if let Some(base) = t.strip_suffix(suffix) {
                    return match base {
                        "听力"|"听力理解"|"听力短文"|"短文听力"|"听力选择"|"听力对话"|"短对话"|"长对话" => Some("listening"),
                        "阅读"|"阅读理解"|"仔细阅读"|"阅读选择"|"英语阅读理解" => Some("reading"),
                        "完形"|"完形填空" => Some("cloze"),
                        "单选"|"单项选择"|"选择" => Some("single"),
                        _ => None,
                    };
                }
            }
            if let Some(size) = t.strip_prefix("选词填空") {
                if let Some((a, b)) = size.split_once('选') {
                    if let (Ok(n), Ok(m)) = (a.parse::<usize>(), b.parse::<usize>()) {
                        if (2..=26).contains(&n) && (1..=n).contains(&m) { return Some("word_bank"); }
                    }
                }
            }
            None
        }
    }
}

/// 从任意文本里提取 A–F 选项字母（去重、升序）
pub fn extract_letters(s: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    for c in s.chars() {
        let u = c.to_ascii_uppercase();
        if ('A'..='F').contains(&u) && !out.contains(&u) {
            out.push(u);
        }
    }
    out.sort();
    out
}

/// 判断题答案归一化为 "对" / "错"。
/// 兼容常见写法：对/错、正确/错误、√/×（以及 ✓ ✔ ✗ ✘ ☑ ☒ ✕ ✖）、T/F、True/False、Y/N、是/否、A/B；
/// 也兼容带补充说明的写法，如「正确（√）」「错（×）」「√（对）」「答案：对」「A. 正确」。
pub fn normalize_judge(s: &str) -> Option<&'static str> {
    // 1) 去掉括号里的补充说明：正确（√） → 正确；√(对) → √
    let mut flat = String::with_capacity(s.len());
    let mut depth = 0i32;
    for c in s.chars() {
        match c {
            '(' | '（' | '[' | '【' => depth += 1,
            ')' | '）' | ']' | '】' => depth = (depth - 1).max(0),
            _ if depth == 0 => flat.push(c),
            _ => {}
        }
    }
    let clean = |x: &str| -> String {
        x.trim()
            .trim_matches(|c: char| c.is_whitespace() || "。.、:：;；!！,，\"'“”‘’".contains(c))
            .to_uppercase()
    };
    let mut t = clean(&flat);
    if t.is_empty() {
        // 整段都在括号里，如「（对）」「(√)」
        t = clean(s);
    }
    if t.is_empty() {
        return None;
    }
    const OK: [&str; 13] = ["对", "正确", "√", "✓", "✔", "☑", "T", "TRUE", "Y", "YES", "是", "A", "对的"];
    const ERR: [&str; 18] = [
        "错", "错误", "不对", "不正确", "×", "✗", "✘", "✕", "✖", "☒", "X", "F", "FALSE", "N", "NO", "否", "B",
        "错的",
    ];
    if ERR.contains(&t.as_str()) {
        return Some("错");
    }
    if OK.contains(&t.as_str()) {
        return Some("对");
    }
    // 2) 答案里夹带了说明文字（如「A. 正确」「选 B」「答案：错」「√ 正确」）：
    //    先看否定说法（「不正确 / 不对」里含有「正确 / 对」）
    if t.contains("不正确") || t.contains("不对") || t.contains("错误") || t.contains("错") {
        return Some("错");
    }
    if t.contains('×') || t.contains('✗') || t.contains('✘') || t.contains('✕') || t.contains('✖') || t.contains('☒') {
        return Some("错");
    }
    if t.contains("正确") || t.contains('√') || t.contains('✓') || t.contains('✔') || t.contains('☑') {
        return Some("对");
    }
    if t.contains('对') {
        return Some("对");
    }
    None
}

/// 校验并归一化答案。错误信息直接展示给用户（预检报告）。
pub fn normalize_answer(qtype: &str, raw: &str, options: &[OptionItem]) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("答案为空".into());
    }
    match qtype {
        "reading" | "cloze" | "listening" => crate::english::key(raw, options),
        "translation" => Ok(raw.to_owned()),
        "word_bank" => crate::english::word_answer(raw,options),
        "single" => {
            let letters = extract_letters(raw);
            if letters.len() != 1 {
                return Err("单选题答案应为 1 个选项字母（如 B）".into());
            }
            let a = letters[0].to_string();
            if !options.is_empty() && !options.iter().any(|o| o.key.eq_ignore_ascii_case(&a)) {
                return Err(format!("答案 {} 不在选项中", a));
            }
            Ok(a)
        }
        "multiple" => {
            let letters = extract_letters(raw);
            if letters.len() < 2 {
                return Err("多选题答案至少需要 2 个选项字母（如 A,C）".into());
            }
            if !options.is_empty() {
                for c in &letters {
                    if !options.iter().any(|o| o.key.eq_ignore_ascii_case(&c.to_string())) {
                        return Err(format!("答案 {} 不在选项中", c));
                    }
                }
            }
            Ok(letters
                .iter()
                .map(|c| c.to_string())
                .collect::<Vec<_>>()
                .join(","))
        }
        "judge" => normalize_judge(raw)
            .map(|s| s.to_string())
            .ok_or_else(|| "判断题答案应为 对/错（或 true/false）".to_string()),
        "fill" => {
            let parts: Vec<String> = raw.split([';', '；']).map(|p| p.trim().to_string()).collect();
            if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
                return Err("填空题答案格式错误：多个空用英文分号 ; 分隔".into());
            }
            let norm_parts: Vec<String> = parts
                .iter()
                .map(|p| {
                    p.split(['|', '｜'])
                        .map(|x| x.trim().to_string())
                        .filter(|x| !x.is_empty())
                        .collect::<Vec<_>>()
                        .join("|")
                })
                .collect();
            if norm_parts.iter().any(|p| p.is_empty()) {
                return Err("填空题答案格式错误：每个空至少有一个答案".into());
            }
            Ok(norm_parts.join(";"))
        }
        _ => Err("题型无法识别".into()),
    }
}

pub fn blanks_count(answer: &str) -> usize {
    answer.split(';').count().max(1)
}

/// 只检查是否交齐了答案。多选少选仍属于有效作答，交给 grade 判错。
pub fn is_complete_answer(qtype: &str, answer: &str, blanks: usize) -> bool {
    if !matches!(qtype, "fill" | "word_bank") {
        return !answer.trim().is_empty();
    }
    // 只认有内容的空。分隔符多了或格式不对仍可能是一次真实错答，不能抹掉。
    let required = blanks.max(1);
    answer_parts(qtype, answer).filter(|s| !s.trim().is_empty()).take(required).count() == required
}

pub(crate) fn answer_parts<'a>(qtype: &str, answer: &'a str) -> impl Iterator<Item = &'a str> {
    let words = qtype == "word_bank";
    answer.split(move |c| matches!(c, ';' | '；') || (words && matches!(c, ',' | '，')))
}

/// 忽略大小写和普通分隔符。保留负号、小数点和代码符号，避免改变答案的含义。
pub fn norm_ans_text(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !"，。、；：？！“”‘’《》,;:?!·".contains(*c)
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 判分：user 为前端提交的答案字符串
pub fn grade(qtype: &str, answer: &str, user: &str) -> bool {
    let user = user.trim();
    if user.is_empty() {
        return false;
    }
    match qtype {
        "reading" | "cloze" | "listening" => answer.eq_ignore_ascii_case(user),
        "word_bank" => answer_parts(qtype, user).map(|p|p.trim().to_ascii_uppercase()).eq(answer.split(';')),
        "single" => {
            let letters = extract_letters(user);
            letters.len() == 1 && letters[0].to_string() == answer
        }
        "multiple" => {
            let letters = extract_letters(user);
            let joined = letters
                .iter()
                .map(|c| c.to_string())
                .collect::<Vec<_>>()
                .join(",");
            joined == answer
        }
        "judge" => normalize_judge(user).map(|j| j == answer).unwrap_or(false),
        "fill" => {
            let answers: Vec<&str> = answer.split(';').collect();
            let users: Vec<&str> = answer_parts(qtype, user).map(str::trim).collect();
            if users.len() != answers.len() {
                return false;
            }
            answers.iter().zip(users.iter()).all(|(a, u)| {
                let un = norm_ans_text(u);
                !un.is_empty() && a.split('|').any(|alt| norm_ans_text(alt) == un)
            })
        }
        _ => false,
    }
}

/// 只折叠排版空白和常见中文句末标点。保留运算符、小数点、大小写与填空分隔符。
fn norm_text(s: &str) -> std::borrow::Cow<'_, str> {
    let text = s.trim().trim_end_matches(['。','？','！']).trim_end();
    if text.contains(char::is_whitespace) {
        text.split_whitespace().collect::<Vec<_>>().join(" ").into()
    } else {
        text.into()
    }
}

/// 独立编码每个字段。题型、选项键或空位不同都不能直接覆盖。
pub fn fingerprint(qtype: &str, stem: &str, options: &[OptionItem], answer: &str) -> String {
    let mut h = DefaultHasher::new();
    qtype.hash(&mut h);
    norm_text(stem).hash(&mut h);
    options.len().hash(&mut h);
    for o in options {
        o.key.hash(&mut h);
        norm_text(&o.text).hash(&mut h);
    }
    norm_text(answer).hash(&mut h);
    format!("{:016x}", h.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_means_every_blank_has_content_not_that_the_answer_is_right() {
        assert!(!is_complete_answer("judge", " 　 ", 1));
        assert!(!is_complete_answer("translation", "\n", 0));
        assert!(is_complete_answer("translation", "one;two", 0));
        assert!(is_complete_answer("multiple", "A", 2));
        assert!(!grade("multiple", "A,B", "A"));
        for value in ["", "甲", "甲;", "；乙", "甲;　", ";", "甲;;"] {
            assert!(!is_complete_answer("fill", value, 2));
        }
        for value in ["甲;乙;丙", "甲;;乙", "甲;乙;"] {
            assert!(is_complete_answer("fill", value, 2));
            assert!(!grade("fill", "甲;乙", value));
        }
        assert!(is_complete_answer("fill", "甲;乙", 1));
        assert!(is_complete_answer("fill", "甲，乙； 丙", 2));
        assert!(is_complete_answer("word_bank", "A，B;C", 3));
        assert!(!is_complete_answer("word_bank", "A， ;C", 3));
    }

    fn opts() -> Vec<OptionItem> {
        vec![
            OptionItem { key: "A".into(), text: "甲".into() },
            OptionItem { key: "B".into(), text: "乙".into() },
            OptionItem { key: "C".into(), text: "丙".into() },
        ]
    }

    #[test]
    fn distinguish_meaningful_symbols() {
        let fp = |s: &str, a: &str| fingerprint("fill", s, &[], a);
        assert_ne!(fp("计算 1+2", "3"), fp("计算 1-2", "3"));
        assert_ne!(fp("填空", "-3;0.5"), fp("填空", "3;05"));
        assert_ne!(fp("填空", "a;b"), fp("填空", "a|b"));
        assert_ne!(fp("填空", "a;b"), fp("填空", "ab"));
        assert_ne!(fp("变量", "X"), fp("变量", "x"));
        assert_ne!(fp("判断", "T"), fingerprint("judge", "判断", &[], "T"));
        assert_eq!(fp("   问题   1？", "3"), fp("问题 1", "3"));
    }

    #[test]
    fn single_and_multiple() {
        assert_eq!(normalize_answer("single", "b", &opts()).unwrap(), "B");
        assert!(normalize_answer("single", "D", &opts()).is_err());
        assert_eq!(normalize_answer("multiple", "c,a", &opts()).unwrap(), "A,C");
        assert!(normalize_answer("multiple", "A", &opts()).is_err());
        assert!(grade("single", "B", "B"));
        assert!(!grade("single", "B", "A"));
        assert!(grade("multiple", "A,C", "CA"));
        assert!(!grade("multiple", "A,C", "A"));
    }

    #[test]
    fn judge_and_fill() {
        assert_eq!(normalize_answer("judge", "true", &[]).unwrap(), "对");
        assert_eq!(normalize_answer("judge", "×", &[]).unwrap(), "错");
        assert!(grade("judge", "对", "正确"));
        assert_eq!(normalize_answer("fill", "北京|北京市; 鲁迅", &[]).unwrap(), "北京|北京市;鲁迅");
        assert!(grade("fill", "北京|北京市;鲁迅", "北京市； 周树人") == false);
        assert!(grade("fill", "北京|北京市;鲁迅|周树人", "北京市； 周树人"));
    }

    #[test]
    fn judge_answer_variants() {
        for s in [
            "对", "正确", "√", "✓", "✔", "☑", "T", "true", "Y", "是", "A", "正确（√）", "√（对）", "对的", "（对）",
            "答案：对", "A. 正确", "√ 正确", " 对。",
        ] {
            assert_eq!(normalize_judge(s), Some("对"), "{s}");
        }
        for s in [
            "错", "错误", "×", "✗", "✘", "✕", "✖", "☒", "F", "false", "N", "否", "B", "不对", "不正确", "错（×）",
            "×（错误）", "错的", "(×)", "B. 错误", "错误（×）",
        ] {
            assert_eq!(normalize_judge(s), Some("错"), "{s}");
        }
        assert_eq!(normalize_judge("可能是"), None);
        assert_eq!(normalize_judge(""), None);
    }

    #[test]
    fn keep_meaningful_symbols() {
        assert!(!grade("fill", "-3;0.5", "3;05"));
        assert!(!grade("fill", "3.14", "314"));
        assert!(!grade("fill", "user_id", "userid"));
        assert!(grade("fill", "北京|北京市;0.5", "北京市；0.5"));
    }

    #[test]
    fn qtype_aliases() {
        assert_eq!(normalize_qtype("单选题"), Some("single"));
        assert_eq!(normalize_qtype("Multiple Choice"), Some("multiple"));
        assert_eq!(normalize_qtype("判断题"), Some("judge"));
        assert_eq!(normalize_qtype("填空"), Some("fill"));
        assert_eq!(normalize_qtype("问答"), None);
    }
}
