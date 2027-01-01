//! 依题型和章节识别 60 分卷。题目仍按单行存储，所属模块与原始题号不作全局去重。
use super::{ApiError, AppState};
use axum::{
    extract::{Path, Query, State},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

const PARTS: [(&str, usize); 4] = [
    ("listening", 10),
    ("word_bank", 10),
    ("reading", 5),
    ("translation", 1),
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    listening: String,
    word_bank: String,
    reading: String,
    translation: String,
}

#[derive(Deserialize)]
pub(crate) struct Request {
    bank_id: i64,
}

fn groups(db: &Connection, bank: i64) -> rusqlite::Result<Vec<(String, String)>> {
    // 题数恰好相同的散题不能当成共用词库，否则限选规则可能使正确答案无法提交。
    let mut stmt = db.prepare(
        "SELECT qtype, chapter, count(*)
         FROM available_questions
         WHERE bank_id=?1 AND qtype IN ('listening','word_bank','reading','translation')
           AND trim(chapter) NOT LIKE '附录%' AND trim(chapter) NOT LIKE '备用%'
         GROUP BY qtype, chapter
         HAVING qtype<>'word_bank'
             OR (count(DISTINCT options)=1 AND min(json_array_length(options))=15
                 AND count(DISTINCT answer)=10 AND max(length(answer))=1 AND min(length(answer))=1)
         ORDER BY min(sort_index),min(id)",
    )?;
    let mut result = Vec::new();
    let mut query = stmt.query([bank])?;
    while let Some(row) = query.next()? {
        let kind: String = row.get(0)?;
        let n = row.get::<_, i64>(2)? as usize;
        if PARTS.contains(&(kind.as_str(), n)) {
            result.push((kind, row.get(1)?));
        }
    }
    Ok(result)
}

pub(crate) async fn options(
    State(st): State<AppState>,
    Query(req): Query<Request>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let available = groups(&conn, req.bank_id)?;
    let mut sets = json!({});
    for (kind, _) in PARTS {
        let parts = available
            .iter()
            .filter(|(k, _)| k == kind)
            .map(|(_, m)| m)
            .collect::<Vec<_>>();
        if parts.is_empty() {
            return Ok(Json(json!({"enabled":false})));
        }
        sets[kind] = json!(parts);
    }
    Ok(Json(json!({"enabled":true,"sections":sets})))
}

pub(super) fn select(conn: &Connection, bank: i64, plan: &Plan) -> Result<Vec<i64>, ApiError> {
    let names = groups(conn, bank)?;
    let mut chosen = Vec::with_capacity(26);
    for ((kind, expected), section) in PARTS.into_iter().zip([
        &plan.listening,
        &plan.word_bank,
        &plan.reading,
        &plan.translation,
    ]) {
        let err = || {
            ApiError::bad(
                "此题库的正卷结构已变化，请重新选择听力 10 题、选词 10 题、阅读 5 题、翻译 1 题。",
            )
        };
        if !names.iter().any(|(k, m)| k == kind && m == section) {
            return Err(err());
        }
        let mut stmt=conn.prepare("SELECT id FROM available_questions WHERE bank_id=?1 AND qtype=?2 AND chapter=?3 ORDER BY sort_index,id")?;
        let ids = stmt
            .query_map(params![bank, kind, section], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        if ids.len() != expected {
            return Err(err());
        }
        chosen.extend(ids);
    }
    Ok(chosen)
}

pub(super) fn value(kind: &str) -> f64 {
    match kind {
        "listening" | "reading" => 2.0,
        "word_bank" => 1.5,
        "translation" => 15.0,
        _ => 0.0,
    }
}

// 译文在交卷后才展示。自评之前不写作答记录，避免任意英文表达被判成错题。
pub(super) fn recompute(r: &mut Value) {
    let full = r["max_score"].as_u64().unwrap_or(100);
    let n = r["total"].as_i64().unwrap_or(0);
    let grades = r["translations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| q["points"].as_i64())
        .collect::<Vec<_>>();
    let count = r["translations"].as_array().map(Vec::len).unwrap_or(0);
    let first = r["objective_correct"].as_i64().unwrap_or(0);
    let correct = first + grades.iter().filter(|&&v| v >= 9).count() as i64;
    let translation_score = grades.iter().sum::<i64>() as f64;
    // 自定义卷的满分也可能为 60。翻译仍按 15 分自评，再按该卷设置等比折算。
    let score = if let Some(scale) = r["custom"]["points"].as_object() {
        let factor = scale.get("translation").and_then(Value::as_f64).unwrap_or(1.0);
        let combined = r["objective_points"].as_f64().unwrap_or(0.0) + translation_score * factor / 15.0;
        (combined * 10.0).round() / 10.0
    } else if full == 60 {
        r["objective_points"].as_f64().unwrap_or(0.0) + translation_score
    } else if n > 0 {
        ((first as f64 + translation_score / 15.0) * 1000.0 / n as f64).round() / 10.0
    } else {
        0.0
    };
    r["score"] = json!(score);
    r["correct_count"] = json!(correct);
    r["pending"] = json!(count - grades.len());
    super::update_accuracy(r, 0);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Mark {
    question_id: i64,
    points: u8,
}

pub(crate) async fn assess(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<Mark>,
) -> Result<Json<Value>, ApiError> {
    if body.points > 15 {
        return Err(ApiError::bad("翻译自评应为 0 至 15 分。"));
    }
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    let (bank, data): (i64, String) = tx
        .query_row(
            "SELECT bank_id,report FROM exams WHERE id=?1 AND status='submitted'",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::bad("请先交卷再自评。"))?;
    let mut report: Value =
        serde_json::from_str(&data).map_err(|_| ApiError::bad("无法读取这份报告。"))?;
    let item = report["translations"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|v| v["id"] == body.question_id))
        .ok_or_else(|| ApiError::bad("报告中没有这道翻译题。"))?;
    if !item["points"].is_null() {
        if item["points"] == body.points {
            super::normalize_report(&mut report);
            return Ok(Json(report));
        }
        return Err(ApiError::bad("本题已经完成自评，请刷新报告。"));
    }
    if !crate::question::is_complete_answer("translation", item["user_answer"].as_str().unwrap_or_default(), 0) {
        return Err(ApiError::bad("未提交译文，不能自评。"));
    }
    item["points"] = json!(body.points);
    let saved = item.clone();
    let ok = body.points >= 9;
    let mut linked = false;
    if let Some(q) = crate::api::recovery::stored_question(&tx, body.question_id)?.filter(|q| {
        q.bank_id == bank && q.qtype == "translation" && saved["fingerprint"] == q.fingerprint
    }) {
        let answer = saved["user_answer"].as_str().unwrap_or_default();
        crate::api::review::record(&tx, &q, "exam", answer, ok, 0, Some(id))?;
        tx.execute(
            "UPDATE banks SET updated_at=datetime('now','localtime') WHERE id=?1",
            [bank],
        )?;
        linked = true;
    }
    let damaged = || ApiError::bad("无法保存自评，请重新打开这份报告。");
    if !ok {
        if linked {
            report["wrong_ids"]
                .as_array_mut()
                .ok_or_else(damaged)?
                .push(json!(body.question_id));
        }
        report["wrong_list"]
            .as_array_mut()
            .ok_or_else(damaged)?
            .push(saved.clone());
    }
    for (key, names) in [
        ("by_type", vec!["翻译".to_string()]),
        (
            "by_knowledge",
            super::split_knowledge(saved["knowledge"].as_str().unwrap_or_default()),
        ),
    ] {
        let entries = report[key].as_array_mut().ok_or_else(damaged)?;
        for label in names {
            if let Some(stat) = entries.iter_mut().find(|v| v["name"] == label) {
                stat["total"] = json!(stat["total"].as_u64().unwrap_or(0) + 1);
                stat["correct"] = json!(stat["correct"].as_u64().unwrap_or(0) + u64::from(ok));
            } else {
                entries.push(json!({"name":label,"total":1,"correct":u8::from(ok)}));
            }
        }
    }
    recompute(&mut report);
    tx.execute(
        "UPDATE exams SET score=?1,report=?2 WHERE id=?3",
        params![report["score"].as_f64(), report.to_string(), id],
    )?;
    tx.commit()?;
    // 自评保留旧卷原始记录，按当前口径整理返回值。
    super::normalize_report(&mut report);
    Ok(Json(report))
}

#[cfg(test)]
#[test]
fn paper_requires_a_consistent_fifteen_word_set() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "
        CREATE TABLE available_questions(
            id INTEGER PRIMARY KEY,bank_id INTEGER DEFAULT 1, qtype TEXT DEFAULT 'word_bank',
            chapter TEXT DEFAULT '选词',sort_index INTEGER DEFAULT 0,options TEXT,answer TEXT
        );",
    )
    .unwrap();
    let opts = serde_json::to_string(&crate::english::words(
        "find|walk|song|tall|bright|now|from|into|row|change|make|city|near|sunny|climb",
    ))
    .unwrap();
    for c in 'A'..='J' {
        db.execute(
            "INSERT INTO available_questions(options,answer) VALUES(?1,?2)",
            params![opts, c.to_string()],
        )
        .unwrap();
    }
    assert_eq!(groups(&db, 1).unwrap().len(), 1);
    for sql in [
        "UPDATE available_questions SET answer='J' WHERE id=1",
        "UPDATE available_questions SET answer='A;B' WHERE id=1",
        "UPDATE available_questions SET options=replace(options,'city','town') WHERE id=1",
        "UPDATE available_questions SET options=json_remove(options,'$[0]')",
        "UPDATE available_questions SET chapter='  备用题'",
    ] {
        let tx = db.unchecked_transaction().unwrap();
        tx.execute(sql, []).unwrap();
        assert!(groups(&tx, 1).unwrap().is_empty());
        tx.rollback().unwrap();
    }
}
