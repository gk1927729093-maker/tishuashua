use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct OptionItem {
    pub key: String,
    pub text: String,
}

/// 一道题在数据库中的完整行（附带错题本状态与题库名）
#[derive(Clone, Debug)]
pub struct QRow {
    pub id: i64,
    pub bank_id: i64,
    pub qtype: String,
    pub stem: String,
    pub options: Vec<OptionItem>,
    pub answer: String,
    pub explanation: String,
    pub chapter: String,
    pub knowledge: String,
    pub difficulty: i64,
    pub tags: String,
    pub source: String,
    pub fingerprint: String,
    pub import_batch_id: Option<i64>,
    pub bookmarked: bool,
    pub note: String,
    pub sort_index: i64,
    pub created_at: String,
    pub wrong_count: i64,
    pub wrong_status: Option<String>,
    pub correct_streak: i64,
    pub mastery: i64,
    pub bank_name: String,
    pub last_wrong_at: Option<String>,
    pub next_review_at: Option<String>,
    pub can_report: bool,
    pub flagged: bool,
    pub images: bool,
}

/// 随机练习和自由组卷使用相同的题型顺序。
pub(crate) fn type_rank(qtype: &str) -> usize {
    match qtype {
        "single" => 0,
        "multiple" => 1,
        "judge" => 2,
        "fill" => 3,
        "reading" => 4,
        "word_bank" => 5,
        "cloze" => 6,
        "listening" => 7,
        "translation" => 8,
        _ => 9,
    }
}

pub fn type_label(qtype: &str) -> &'static str {
    match qtype {
        "single" => "单选",
        "multiple" => "多选",
        "judge" => "判断",
        "fill" => "填空",
        "reading" => "阅读理解",
        "word_bank" => "选词填空",
        "cloze" => "完形填空",
        "listening" => "听力理解",
        "translation" => "翻译",
        _ => "题目",
    }
}

impl QRow {
    /// 做题时下发给前端的题目：不含答案与解析，防止"偷看"
    pub fn to_public(&self) -> Value {
        let (passage,stem) = crate::english::split(&self.qtype,&self.stem);
        let mut item = json!({
            "id": self.id,
            "bank_id": self.bank_id,
            "bank_name": self.bank_name,
            "qtype": self.qtype,
            "type_label": type_label(&self.qtype),
            "stem": stem,
            "passage":passage,
            "original_no":crate::english::origin(&self.source,"原题号 "),
            "book_page":crate::english::origin(&self.source,"教材页码 "),
            "options": self.options,
            "chapter": self.chapter,
            "knowledge": self.knowledge,
            "difficulty": self.difficulty,
            "blanks": crate::question::blanks_count(&self.answer),
            "can_report": self.can_report,
            "flagged": self.flagged,
            "bookmarked": self.bookmarked,
            "note": self.note,
            "wrong_count": self.wrong_count,
            "wrong_status": self.wrong_status,
            "correct_streak": self.correct_streak,
            "mastery": self.mastery,
        });
        if self.images {item["images"]=json!(true);}
        item
    }

    /// 带答案解析的完整题目（题库列表、错题详情、复盘用）
    pub fn to_full(&self) -> Value {
        let mut v = self.to_public();
        if let Value::Object(ref mut m) = v {
            m.insert("answer".into(), json!(self.answer));
            m.insert("explanation".into(), json!(self.explanation));
            m.insert("tags".into(), json!(self.tags));
            m.insert("source".into(), json!(self.source));
            m.insert("created_at".into(), json!(self.created_at));
            m.insert("import_batch_id".into(), json!(self.import_batch_id));
            m.insert("fingerprint".into(), json!(self.fingerprint));
            m.insert("sort_index".into(), json!(self.sort_index));
            m.insert("last_wrong_at".into(), json!(self.last_wrong_at));
            m.insert("next_review_at".into(), json!(self.next_review_at));
        }
        v
    }
}

/// 更新错题本后的状态
#[derive(Default, Clone, Copy, Debug)]
pub struct WrongState {
    pub wrong_count: i64,
    pub correct_streak: i64,
    pub mastery: i64,
    pub status: Option<&'static str>,
    pub mastered_now: bool,
}
