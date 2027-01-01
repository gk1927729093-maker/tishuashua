//! 模拟考试、学习统计、演示数据重置

use super::{pct, split_knowledge, ApiError, AppState};
use crate::db::{self, BANK_Q_SELECT};
use crate::models::type_label;
use crate::question::{answer_parts, blanks_count, is_complete_answer};
use axum::extract::{Path, Query, State};
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
pub(super) mod paper;
pub(super) mod custom;
pub(super) mod focus;

fn upsert_stat(list: &mut Vec<(String, i64, i64)>, name: &str, ok: bool) {
    if let Some(e) = list.iter_mut().find(|(n, _, _)| n == name) {
        e.1 += 1;
        if ok {
            e.2 += 1;
        }
    } else {
        list.push((name.to_string(), 1, if ok { 1 } else { 0 }));
    }
}

#[derive(Deserialize)]
pub struct ExamStartReq {
    pub bank_id: i64,
    pub count: Option<usize>,
    pub duration_min: Option<i64>,
    // 新客户端创建后统一从详情页取题，保留旧接口的默认题目列表。
    #[serde(default)]
    pub summary_only: bool,
    pub(crate) paper: Option<paper::Plan>,
    pub(crate) custom: Option<custom::Plan>,
}

/// 新卷只从可见题抽取。已开考的试卷按原题号取题，超时待交卷也不能缩短试卷。
fn exam_questions(conn: &rusqlite::Connection, ids: &str, bank: i64) -> rusqlite::Result<Vec<Value>> {
    // 一元 + 让 SQLite 通过主键逐题定位，避免按题库索引扫描每道题后反复展开整份 JSON。
    let mut stmt = conn.prepare_cached(&format!(
        "{} JOIN json_each(?1) pick ON q.id = pick.value WHERE +q.bank_id = ?2 ORDER BY pick.key",
        BANK_Q_SELECT
    ))?;
    let rows = stmt.query_map(params![ids, bank], |r| Ok(db::map_q(r)?.to_public()))?;
    rows.collect()
}

/// POST /api/exam/start —— 随机组卷开考
pub async fn start(State(st): State<AppState>, Json(req): Json<ExamStartReq>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let bank_name: String = conn
        .query_row("SELECT name FROM available_banks WHERE id = ?1", params![req.bank_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| ApiError::not_found("题库不存在"))?;
    let paper60=req.paper.is_some();
    let ids=if let Some(plan)=&req.custom{
        if paper60 || req.count.is_some() {
            return Err(ApiError::bad("自由组卷不能与整卷或快速抽题同时使用"));
        }
        if !(1..=300).contains(&req.duration_min.unwrap_or(10)) {
            return Err(ApiError::bad("考试时长应为 1 至 300 分钟"));
        }
        custom::select(&conn,req.bank_id,plan)?
    }else if let Some(plan)=&req.paper{
        paper::select(&conn,req.bank_id,plan)?
    }else{
    let mut stmt = conn.prepare("SELECT id,qtype,CASE WHEN qtype IN ('reading','cloze','listening','word_bank') THEN stem ELSE '' END,chapter
        FROM available_questions WHERE bank_id = ?1 ORDER BY sort_index,id")?;
    let choices:Vec<(i64,String,String,String)>=stmt.query_map([req.bank_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?.collect::<rusqlite::Result<_>>()?;
    drop(stmt);
    if choices.is_empty() {
        return Err(ApiError::bad("题库里还没有题目，先导入或添加题目"));
    }
    let count=match req.count {Some(0)=>choices.len(),n=>n.unwrap_or(10)};
    crate::english::shuffled_by_chapter(choices.iter().map(|(id,kind,text,chapter)|(*id,kind.as_str(),text.as_str(),chapter.as_str(),req.bank_id)),count)
    };
    let question_ids = serde_json::to_string(&ids)?;
    let questions = if req.summary_only { Vec::new() } else { exam_questions(&conn, &question_ids, req.bank_id)? };
    let duration_sec = req.duration_min.unwrap_or(10).clamp(1, 300) * 60;
    conn.execute(
        "INSERT INTO exams (bank_id, question_ids, answers, status, duration_sec, started_at,report)
         VALUES (?1, ?2, '{}', 'ongoing', ?3, datetime('now','localtime'),?4)",
        params![req.bank_id, question_ids, duration_sec, json!({"paper60":paper60,"custom":req.custom}).to_string()],
    )?;
    let exam_id = conn.last_insert_rowid();
    Ok(Json(json!({
        "exam_id": exam_id,
        "bank_id": req.bank_id,
        "bank_name": bank_name,
        "duration_sec": duration_sec,
        "total": ids.len(),
        "paper60":paper60,
        "custom":req.custom,
        "questions": questions,
    })))
}

/// GET /api/exam/{id} —— 进行中：题目+已存答案+剩余时间；已交卷：报告
pub async fn detail(State(st): State<AppState>, Path(id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let row = conn
        .query_row(
            "SELECT bank_id, question_ids, answers, status, duration_sec, started_at, submitted_at, score, report,
                    COALESCE((SELECT name FROM available_banks WHERE id = exams.bank_id), '')
             FROM exams WHERE id = ?1 AND NOT EXISTS(SELECT 1 FROM visible_trash WHERE bank=exams.bank_id)",
            params![id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<f64>>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("考试不存在"))?;
    let (bank_id, question_ids, answers, status, duration_sec, started_at, submitted_at, score, report, bank_name) = row;

    if status == "ongoing" {
        let plan: Value = serde_json::from_str(&report).unwrap_or_default();
        let questions = exam_questions(&conn, &question_ids, bank_id)?;
        let remaining: i64 = conn
            .query_row(
                "SELECT CAST(strftime('%s', ?1, '+' || ?2 || ' seconds') AS INTEGER) - CAST(strftime('%s','now','localtime') AS INTEGER)",
                params![started_at, duration_sec],
                |r| r.get(0),
            )
            .unwrap_or(0);
        Ok(Json(json!({
            "id": id,
            "status": "ongoing",
            "paper60":plan["paper60"]==true,
            "custom":plan["custom"],
            "bank_id": bank_id,
            "bank_name": bank_name,
            "duration_sec": duration_sec,
            "remaining_sec": remaining.max(0),
            "answers": serde_json::from_str::<Value>(&answers).unwrap_or_else(|_| json!({})),
            "questions": questions,
        })))
    } else {
        let mut report: Value = serde_json::from_str(&report).unwrap_or_else(|_| json!({}));
        normalize_report(&mut report);
        Ok(Json(json!({
            "id": id,
            "status": "submitted",
            "bank_id": bank_id,
            "bank_name": bank_name,
            "score": score,
            "submitted_at": submitted_at,
            "report": report,
        })))
    }
}

#[derive(Deserialize)]
pub struct ExamAnswerReq {
    pub question_id: i64,
    pub answer: String,
}

/// 离开页面、锁屏或切到后台都不暂停考试。到期只使用已保存的答案。
fn in_time(conn: &rusqlite::Connection, id: i64) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT datetime(started_at, '+' || duration_sec || ' seconds') > datetime('now','localtime')
         FROM exams WHERE id = ?1",
        params![id], |r| r.get(0),
    )
}

/// POST /api/exam/{id}/answer —— 考试中保存单题答案（不判分、不泄露答案）
pub async fn save_answer(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<ExamAnswerReq>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let row: Option<(String, String)> = conn
        .query_row("SELECT status, answers FROM exams WHERE id = ?1", params![id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    let (status, answers_str) = row.ok_or_else(|| ApiError::not_found("考试不存在"))?;
    if status != "ongoing" {
        return Err(ApiError::bad("考试已交卷"));
    }
    if !in_time(&conn, id)? {
        return Err(ApiError::bad("考试时间已到，将按已保存的答案交卷"));
    }
    let mut map: Map<String, Value> = serde_json::from_str(&answers_str).unwrap_or_default();
    if req.answer.trim().is_empty() {
        map.remove(&req.question_id.to_string());
    } else {
        map.insert(req.question_id.to_string(), Value::String(req.answer.trim().to_string()));
    }
    conn.execute(
        "UPDATE exams SET answers = ?1 WHERE id = ?2",
        params![Value::Object(map).to_string(), id],
    )?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct SubmitReq {
    #[serde(default)]
    pub answers: Option<Map<String, Value>>,
}

/// 部分填写属于未交齐的子集。全空的分隔符占位不算部分填写。
fn has_filled_part(kind: &str, value: &str) -> bool {
    matches!(kind, "fill" | "word_bank") && answer_parts(kind, value).any(|s| !s.trim().is_empty())
}

/// 旧卷只按交卷时留下的快照分类。没有答案或空数证据时保留原有判定。
/// 只调整返回给界面的副本，不覆盖旧卷分数、历史自评及原始作答。
pub(crate) fn normalize_report(report: &mut Value) {
    if !report.is_object() || report["unanswered_ids"].is_array() {
        return;
    }
    let mut seen = HashSet::new();
    let mut omitted = Vec::new();
    let mut incomplete = Vec::new();
    let mut types = HashMap::new();
    let mut topics = HashMap::new();
    let mut blank_correct = 0;
    let mut pending = 0_u64;
    for key in ["translations", "wrong_list"] {
        for item in report[key].as_array().into_iter().flatten() {
            let Some(id) = item["id"].as_i64() else { continue };
            let awaiting = key == "translations" && item["points"].is_null();
            // 未评分且缺译文的旧题没有可供自评的内容。已经判分的题缺少快照时保留原判。
            let value = match item["user_answer"].as_str() {
                Some(text) => text,
                None if awaiting => "",
                None => continue,
            };
            let kind = item["qtype"].as_str().unwrap_or(if key == "translations" { "translation" } else { "" });
            let blanks = item["blanks"].as_u64().filter(|&n| n > 0).map(|n| n as usize)
                .or_else(|| item["answer"].as_str().filter(|a| !a.trim().is_empty()).map(blanks_count))
                .unwrap_or(1);
            if is_complete_answer(kind, value, blanks) {
                pending += u64::from(awaiting);
                continue;
            }
            if !seen.insert(id) {
                continue;
            }
            omitted.push(id);
            if has_filled_part(kind, value) {
                incomplete.push(id);
            }
            if awaiting {
                continue;
            }
            // 老版本允许对空译文打分。保留原分数，只从学习统计减去这一次。
            let passed = u64::from(key == "translations" && item["points"].as_i64().is_some_and(|n| n >= 9));
            blank_correct += passed;
            let subtract = |map: &mut HashMap<String, (u64, u64)>, label: String| {
                let stat = map.entry(label).or_default();
                stat.0 += 1;
                stat.1 += passed;
            };
            subtract(&mut types, type_label(kind).into());
            for label in split_knowledge(item["knowledge"].as_str().unwrap_or_default()) {
                subtract(&mut topics, label);
            }
        }
    }
    let excluded = |id: &Value| id.as_i64().is_some_and(|i| seen.contains(&i));
    if let Some(ids) = report["wrong_ids"].as_array_mut() {
        ids.retain(|id| !excluded(id));
    }
    if let Some(rows) = report["wrong_list"].as_array_mut() {
        rows.retain(|q| !excluded(&q["id"]));
    }
    if let Some(rows) = report["translations"].as_array_mut() {
        rows.retain(|q| !q["points"].is_null() || (q["id"].as_i64().is_some() && !excluded(&q["id"])));
    }
    for (key, deductions) in [("by_type", types), ("by_knowledge", topics)] {
        if let Some(rows) = report[key].as_array_mut() {
            rows.retain_mut(|row| {
                let Some(&(n, correct)) = deductions.get(row["name"].as_str().unwrap_or_default()) else {
                    return true;
                };
                let total = row["total"].as_u64().unwrap_or(0).saturating_sub(n);
                row["total"] = json!(total);
                row["correct"] = json!(row["correct"].as_u64().unwrap_or(0).saturating_sub(correct));
                total > 0
            });
        }
    }
    report["unanswered_ids"] = json!(omitted);
    report["incomplete_ids"] = json!(incomplete);
    report["pending"] = json!(pending);
    update_accuracy(report, blank_correct);
}

fn update_accuracy(report: &mut Value, blank_correct: u64) {
    let omitted = report["unanswered_ids"].as_array().map_or(0, Vec::len) as u64;
    let graded = report["total"].as_u64().unwrap_or(0)
        .saturating_sub(omitted).saturating_sub(report["pending"].as_u64().unwrap_or(0));
    let correct = report["correct_count"].as_u64().unwrap_or(0).saturating_sub(blank_correct);
    report["graded_count"] = json!(graded);
    report["graded_correct"] = json!(correct);
    report["accuracy"] = json!(pct(correct as i64, graded as i64));
}

/// POST /api/exam/{id}/submit —— 交卷判分，生成报告，错题进错题本
pub async fn submit(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<SubmitReq>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let row = conn
        .query_row(
            "SELECT bank_id, question_ids, answers, status, duration_sec, started_at, report FROM exams WHERE id = ?1 AND bank_id IN (SELECT id FROM available_banks)",
            params![id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("考试不存在"))?;
    let (bank_id, question_ids, answers_str, status, duration_sec, started_at, metadata) = row;
    // 自动交卷和手动重试可能同时到达。持有同一把数据库锁，后到的请求只读取首次提交结果。
    if status == "submitted" {
        let mut saved: Value = serde_json::from_str(&metadata)
            .map_err(|_| ApiError::bad("暂时无法读取已保存的考试报告。"))?;
        if !saved.is_object() { return Err(ApiError::bad("暂时无法读取已保存的考试报告。")); }
        normalize_report(&mut saved);
        return Ok(Json(saved));
    }
    if status != "ongoing" {
        return Err(ApiError::bad("这场考试目前不能交卷。"));
    }

    let mut answers: Map<String, Value> = serde_json::from_str(&answers_str).unwrap_or_default();
    if in_time(&conn, id)? {
        if let Some(extra) = req.answers {
            for (k, v) in extra {
                answers.insert(k, v);
            }
        }
    }
    let tx = conn.unchecked_transaction()?;
    let ids: Vec<i64> = serde_json::from_str(&question_ids).unwrap_or_default();

    let mut total = 0i64;
    let mut correct_count = 0i64;
    let mut by_type: Vec<(String, i64, i64)> = Vec::new();
    let mut by_knowledge: Vec<(String, i64, i64)> = Vec::new();
    let mut wrong_list: Vec<Value> = Vec::new();
    let mut wrong_ids: Vec<i64> = Vec::new();
    let mut unanswered_ids = Vec::new();
    let mut incomplete_ids = Vec::new();
    let plan: Value = serde_json::from_str(&metadata).unwrap_or_default();
    let paper60=plan["paper60"]==true;
    let points=plan["custom"]["points"].as_object();
    let mut full_points=0.0;
    let mut translations=Vec::new();
    let mut objective_points=0.0;

    for qid in &ids {
        let q = match super::recovery::stored_question(&conn, *qid)? {
            Some(q) if q.bank_id==bank_id => q,
            _ => continue,
        };
        let user_answer = answers.get(&qid.to_string()).and_then(Value::as_str).unwrap_or("");
        total += 1;
        let weight=if let Some(values)=points {
            let value=values.get(&q.qtype).and_then(Value::as_f64).unwrap_or(1.0);
            full_points+=value;
            value
        } else if paper60 { paper::value(&q.qtype) } else { 0.0 };
        // 漏答仍占卷面题量和分值，但不写作答、同步或错题，也不生成翻译自评。
        if !is_complete_answer(&q.qtype, user_answer, blanks_count(&q.answer)) {
            unanswered_ids.push(q.id);
            if has_filled_part(&q.qtype, user_answer) {
                incomplete_ids.push(q.id);
            }
            continue;
        }
        if q.qtype=="translation" {
            translations.push(json!({"id":q.id,"qtype":"translation","stem":q.stem,"knowledge":q.knowledge,
            "chapter":q.chapter,"answer":q.answer,"explanation":q.explanation,"fingerprint":q.fingerprint,
            "user_answer":user_answer,"options":[],"points":null}));
            continue;
        }
        let ok = crate::question::grade(&q.qtype, &q.answer, user_answer);
        if ok {
            correct_count += 1;
            objective_points+=weight;
        }
        super::review::record(&conn, &q, "exam", user_answer, ok, 0, Some(id))?;
        upsert_stat(&mut by_type, type_label(&q.qtype), ok);
        for k in split_knowledge(&q.knowledge) {
            upsert_stat(&mut by_knowledge, &k, ok);
        }
        if !ok {
            wrong_ids.push(q.id);
            // 报告保留交卷时的判分证据，不复制私人笔记、收藏状态与题库统计。
            let (passage,stem)=crate::english::split(&q.qtype,&q.stem);
            let v=json!({"id":q.id,"qtype":q.qtype,"stem":stem,"passage":passage,
                "options":q.options,"answer":q.answer,"user_answer":user_answer,
                "explanation":q.explanation,"knowledge":q.knowledge,"chapter":q.chapter,
                "blanks":blanks_count(&q.answer)});
            wrong_list.push(v);
        }
    }
    by_type.sort_by_key(|(n, _, _)| {
        ["单选", "多选", "判断", "填空"].iter().position(|x| x == n).unwrap_or(9)
    });
    by_knowledge.sort_by(|a, b| {
        let aa = if a.1 > 0 { a.2 as f64 / a.1 as f64 } else { 0.0 };
        let ba = if b.1 > 0 { b.2 as f64 / b.1 as f64 } else { 0.0 };
        aa.partial_cmp(&ba).unwrap_or(std::cmp::Ordering::Equal).then(b.1.cmp(&a.1))
    });

    let elapsed: i64 = conn
        .query_row(
            "SELECT MAX(0, CAST(strftime('%s','now','localtime') AS INTEGER) - CAST(strftime('%s', ?1) AS INTEGER))",
            params![started_at],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let elapsed = elapsed.min(duration_sec);
    let score = if total > 0 { (correct_count as f64 * 1000.0 / total as f64).round() / 10.0 } else { 0.0 };
    let submitted_at: String = conn.query_row("SELECT datetime('now','localtime')", [], |r| r.get(0))?;

    let mut report = json!({
        "max_score":if points.is_some(){json!(full_points)}else if paper60{json!(60)}else{json!(100)},
        "paper60":paper60,
        "custom":plan["custom"],
        "objective_correct":correct_count,
        "objective_points":if paper60||points.is_some(){Some(objective_points)}else{None},
        "exam_id": id,
        "bank_id": bank_id,
        "total": total,
        "correct_count": correct_count,
        "score": score,
        "accuracy": pct(correct_count, total),
        "duration_sec": elapsed,
        "submitted_at": submitted_at,
        "wrong_ids": wrong_ids,
        "unanswered_ids": unanswered_ids,
        "incomplete_ids": incomplete_ids,
        "by_type": by_type.iter().map(|(n, t, c)| json!({"name": n, "total": t, "correct": c})).collect::<Vec<_>>(),
        "by_knowledge": by_knowledge.iter().map(|(n, t, c)| json!({"name": n, "total": t, "correct": c})).collect::<Vec<_>>(),
    });
    report["wrong_list"]=Value::Array(wrong_list);
    report["translations"]=Value::Array(translations);

    paper::recompute(&mut report);
    let score=report["score"].as_f64().unwrap_or(0.0);
    conn.execute(
        "UPDATE exams SET status = 'submitted', answers = ?1, submitted_at = datetime('now','localtime'), score = ?2, report = ?3 WHERE id = ?4",
        params![Value::Object(answers).to_string(), score, report.to_string(), id],
    )?;
    conn.execute("UPDATE banks SET updated_at = datetime('now','localtime') WHERE id = ?1", params![bank_id])?;

    tx.commit()?;
    Ok(Json(report))
}

#[derive(Default, Deserialize)]
pub struct HistoryQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub ongoing_limit: Option<i64>,
}

/// GET /api/exams —— limit 为 0 时只查进行中的考试，默认仍返回最近 10 份报告。
pub async fn history(
    State(st): State<AppState>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let limit = query.limit.unwrap_or(10).clamp(0, 100);
    let offset = query.offset.unwrap_or(0).max(0);
    let ongoing_limit = query.ongoing_limit.map(|n| n.max(0)).unwrap_or(-1);
    let mut items = Vec::new();
    let mut total = 0_i64;
    if limit > 0 {
        total = conn.query_row("SELECT COUNT(*) FROM exams WHERE status = 'submitted' AND NOT EXISTS(SELECT 1 FROM visible_trash WHERE bank=exams.bank_id)", [], |r| r.get(0))?;
        // 只取汇总值。旧卷按可自评的译文核对待评数量，避免载入整份错题快照。
        let mut stmt = conn.prepare(
            "SELECT e.id, e.bank_id, COALESCE(b.name, ''), e.score, e.submitted_at,
                    CASE WHEN json_valid(e.report)
                         THEN json_extract(e.report,'$.correct_count','$.total','$.duration_sec','$.max_score','$.pending')
                         ELSE '[]' END,
                    CASE WHEN json_valid(e.report) THEN
                        CASE WHEN json_type(e.report,'$.unanswered_ids') IS NULL
                        THEN (SELECT json_group_array(json_extract(t.value,'$.user_answer'))
                              FROM json_each(e.report,'$.translations') t
                              WHERE t.type='object' AND json_type(t.value,'$.id')='integer'
                                AND json_extract(t.value,'$.points') IS NULL)
                        END
                    END
             FROM exams e LEFT JOIN available_banks b ON b.id = e.bank_id
             WHERE e.status = 'submitted' AND NOT EXISTS(SELECT 1 FROM visible_trash WHERE bank=e.bank_id) ORDER BY e.id DESC LIMIT ?1 OFFSET ?2",
        )?;
        let rows = stmt.query_map(params![limit, offset], |r| {
            let meta: Value = serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or(Value::Null);
            let mut pending = meta[4].as_u64().unwrap_or(0);
            if let Some(data) = r.get::<_, Option<String>>(6)? {
                let texts: Vec<Value> = serde_json::from_str(&data).unwrap_or_default();
                pending = texts.iter().filter_map(Value::as_str).filter(|s| !s.trim().is_empty()).count() as u64;
            }
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "bank_id": r.get::<_, i64>(1)?,
                "bank_name": r.get::<_, String>(2)?,
                "score": r.get::<_, Option<f64>>(3)?,
                "submitted_at": r.get::<_, Option<String>>(4)?,
                "correct_count": meta[0].as_i64().unwrap_or(0),
                "total": meta[1].as_i64().unwrap_or(0),
                "duration_sec": meta[2].as_i64().unwrap_or(0),
                "max_score":meta[3].as_f64().unwrap_or(100.0),
                "pending":pending,
            }))
        })?;
        items = rows.collect::<rusqlite::Result<_>>()?;
    }
    let mut open = conn.prepare(
        "SELECT e.id, e.bank_id, b.name, e.question_ids, e.answers, e.started_at, e.duration_sec,
                MAX(0, CAST(strftime('%s',e.started_at) AS INTEGER) + e.duration_sec - CAST(strftime('%s','now','localtime') AS INTEGER)) AS remaining
         FROM exams e JOIN available_banks b ON b.id = e.bank_id
         WHERE e.status = 'ongoing' ORDER BY (remaining > 0) DESC, e.id DESC LIMIT ?1",
    )?;
    // 和答题卡一致，只统计尚在题库并且每一空都已填写的题。
    let mut slots = conn.prepare(
        "SELECT q.id, q.qtype, CASE WHEN q.qtype IN ('fill','word_bank') THEN 1 + length(q.answer) - length(replace(q.answer, ';', '')) ELSE 1 END
         FROM json_each(?1) pick CROSS JOIN bank_questions q ON q.id = pick.value WHERE q.bank_id = ?2",
    )?;
    let mut ongoing = Vec::new();
    let mut rows = open.query(params![ongoing_limit])?;
    while let Some(r) = rows.next()? {
        let ids: String = r.get(3)?;
        let bank: i64 = r.get(1)?;
        let saved: Map<String, Value> = serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default();
        let mut questions = slots.query(params![ids, bank])?;
        let (mut count, mut answered) = (0, 0);
        while let Some(q) = questions.next()? {
            count += 1;
            let id = q.get::<_, i64>(0)?.to_string();
            if let Some(value) = saved.get(&id).and_then(Value::as_str) {
                if is_complete_answer(&q.get::<_, String>(1)?, value, q.get::<_, i64>(2)? as usize) { answered += 1; }
            }
        }
        if count == 0 { continue; }
        ongoing.push(json!({
            "id": r.get::<_, i64>(0)?, "bank_id": bank, "bank_name": r.get::<_, String>(2)?,
            "total": count, "answered": answered, "started_at": r.get::<_, String>(5)?,
            "duration_sec": r.get::<_, i64>(6)?, "remaining_sec": r.get::<_, i64>(7)?,
        }));
    }
    Ok(Json(json!({ "exams": items, "ongoing": ongoing, "total": total, "offset": offset, "limit": limit })))
}

/// GET /api/stats —— 首页与统计页数据
pub async fn stats(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let done_questions:i64=conn.prepare_cached(
        "SELECT count(DISTINCT question_id) FROM visible_answers")?.query_row([],|r|r.get(0))?;
    let (wrong_active,wrong_mastered,due_review):(i64,i64,i64) = conn.prepare_cached(
        "SELECT count(*) FILTER(WHERE w.status='active'),count(*) FILTER(WHERE w.status='mastered'),
                count(*) FILTER(WHERE w.status='active' AND w.next_review_at<=datetime('now','localtime'))
          FROM visible_wrongs w")?
        .query_row([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;

    // 一次按日汇总，供累计、今日、连续打卡和近七日四处使用。零作答的日期同样返回。
    let mut stmt=conn.prepare_cached(
        "WITH RECURSIVE week(d) AS (
             SELECT date('now','localtime','-6 days')
             UNION ALL SELECT date(d,'+1 day') FROM week WHERE d<date('now','localtime')
         ), daily(d,n,ok) AS (
             SELECT date(answered_at),count(*),sum(is_correct) FROM visible_answers GROUP BY 1
             UNION ALL SELECT d,0,0 FROM week
         )
         SELECT d,sum(n),sum(ok),CAST(julianday(date('now','localtime'))-julianday(d) AS INTEGER)
         FROM daily GROUP BY d ORDER BY d DESC")?;
    let mut days=stmt.query([])?;
    let (mut today_count,mut today_correct,mut total_count,mut total_correct)=(0i64,0i64,0i64,0i64);
    let mut last7=Vec::with_capacity(7);
    let (mut streak_days,mut expected)=(0i64,0i64);
    while let Some(row)=days.next()?{
        let n:i64=row.get(1)?;
        let ok:i64=row.get(2)?;
        total_count+=n;
        total_correct+=ok;
        let Some(age)=row.get::<_,Option<i64>>(3)? else {continue};
        if age==0 {
            today_count=n;
            today_correct=ok;
            if n==0 {expected=1;}
        }
        if age==expected && n>0 {
            streak_days+=1;
            expected+=1;
        }
        if (0..7).contains(&age) {
            last7.push(json!({"date":row.get::<_,String>(0)?,"count":n,"correct":ok}));
        }
    }
    last7.reverse();

    // 薄弱知识点（跨题库）
    let mut stmt=conn.prepare_cached(
        "SELECT q.knowledge,count(a.id),coalesce(sum(a.is_correct),0) FROM available_questions q
         LEFT JOIN visible_answers a ON q.id=a.question_id WHERE q.knowledge<>'' GROUP BY q.id")?;
    let mut iter=stmt.query([])?;
    let mut kq=HashMap::new();
    while let Some(row)=iter.next()? {
        let (n,ok):(i64,i64)=(row.get(1)?,row.get(2)?);
        for name in split_knowledge(&row.get::<_,String>(0)?) {
            let counts=kq.entry(name).or_insert((0i64,0i64,0i64));
            counts.0+=1;
            counts.1+=n;
            counts.2+=ok;
        }
    }
    let mut weak: Vec<(String, i64, i64, i64)> = kq
        .into_iter()
        .filter(|(_, (_, a, _))| *a > 0)
        .map(|(n, (q, a, c))| (n, q, a, c))
        .collect();
    weak.sort_by(|a, b| {
        let aa = a.3 as f64 / a.2 as f64;
        let ba = b.3 as f64 / b.2 as f64;
        aa.partial_cmp(&ba).unwrap_or(std::cmp::Ordering::Equal).then(b.2.cmp(&a.2))
    });
    weak.truncate(5);
    let weak_knowledge: Vec<Value> = weak
        .iter()
        .map(|(n, q, a, c)| json!({"name": n, "total": q, "attempts": a, "accuracy": pct(*c, *a)}))
        .collect();

    Ok(Json(json!({
        "today_count": today_count,
        "today_correct": today_correct,
        "today_accuracy": pct(today_correct, today_count),
        "total_count": total_count,
        "total_correct": total_correct,
        "accuracy": pct(total_correct, total_count),
        "done_questions": done_questions,
        "streak_days": streak_days,
        "wrong_active": wrong_active,
        "wrong_mastered": wrong_mastered,
        "due_review": due_review,
        "last7": last7,
        "weak_knowledge": weak_knowledge,
        "daily_goal": 20,
    })))
}

/// POST /api/demo/reset —— 清空并恢复示例数据
pub async fn demo_reset(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let mut conn = st.db.lock().unwrap();
    if super::profiles::current(&conn)?<=0 && conn.query_row("SELECT EXISTS(SELECT 1 FROM banks WHERE source='plaza')",[],|r|r.get::<_,bool>(0))? {
        return Err(ApiError::bad("本机有登录后才能使用的广场题库。请先登录，再确认是否重置全部题库。"));
    }
    crate::seed::reset(&mut conn)?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn fixture() -> AppState {
        let db = db::open(":memory:");
        db.execute_batch(
            "INSERT INTO banks (name,created_at,updated_at) VALUES ('临时题库','','');
             INSERT INTO questions (bank_id,qtype,stem,answer,created_at)
              VALUES (1,'fill','两个空','甲;乙',''), (1,'judge','判断题','对','');
             INSERT INTO exams (bank_id,question_ids,answers,started_at)
              VALUES (1,'[2,1]','{\"1\":\"甲;\",\"2\":\"对\"}',datetime('now','localtime'));"
        ).unwrap();
        AppState { db: Arc::new(Mutex::new(db)), cloud_token: None }
    }

    #[tokio::test]
    async fn duplicate_submission_keeps_first_answers_and_all_learning_counts() {
        let state = fixture();
        let send = |answer| submit(State(state.clone()), Path(1), Json(SubmitReq {
            answers: Some(serde_json::from_value(json!({"2":answer})).unwrap()),
        }));
        let original = send("错").await.unwrap().0;
        let repeated = send("对").await.unwrap().0;
        assert_eq!(repeated, original);
        assert_eq!(repeated["wrong_ids"], json!([2]));
        assert_eq!(repeated["unanswered_ids"], json!([1]));
        {
            let db = state.db.lock().unwrap();
            let snapshot: (String,i64,i64) = db.query_row(
                "SELECT json_extract(answers,'$.\"2\"'),(SELECT COUNT(*) FROM answer_records),
                 (SELECT wrong_count FROM wrong_questions WHERE question_id=2) FROM exams WHERE id=1",
                [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            assert_eq!(snapshot, ("错".into(),1,1));
            db.execute("UPDATE exams SET status='cancelled' WHERE id=1",[]).unwrap();
        }
        assert!(send("对").await.is_err());
    }

    #[tokio::test]
    async fn history_paginates_and_counts_complete_answers() {
        let st = fixture();
        st.db.lock().unwrap().execute_batch(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<13)
             INSERT INTO exams(bank_id,status,started_at,submitted_at,score,report)
             SELECT 1,'submitted','','',50,'{\"correct_count\":1,\"total\":2,\"duration_sec\":42}' FROM n;"
        ).unwrap();
        let list = history(State(st.clone()), Query(HistoryQuery::default())).await.unwrap_or_else(|e| panic!("{}", e.message)).0;
        assert_eq!(list["total"], 13);
        assert_eq!(list["exams"].as_array().unwrap().len(), 10);
        assert_eq!(list["exams"][0]["duration_sec"], 42);
        assert_eq!(list["ongoing"][0]["answered"], 1);
        assert_eq!(list["ongoing"][0]["total"], 2);
        let detail = detail(State(st.clone()), Path(1)).await.unwrap_or_else(|e| panic!("{}", e.message)).0;
        assert_eq!(detail["questions"][0]["id"], 2);
        assert_eq!(detail["questions"][1]["blanks"], 2);
        let _ = save_answer(State(st.clone()), Path(1), Json(ExamAnswerReq { question_id:1, answer:"甲;乙".into() }))
            .await.unwrap_or_else(|e| panic!("{}", e.message));
        let page = HistoryQuery { offset:Some(10), ..Default::default() };
        let list = history(State(st), Query(page)).await.unwrap_or_else(|e| panic!("{}", e.message)).0;
        assert_eq!(list["exams"].as_array().unwrap().len(), 3);
        assert_eq!(list["ongoing"][0]["answered"], 2);
    }

    #[tokio::test]
    async fn expired_exam_ignores_unsaved_drafts() {
        let st = fixture();
        st.db.lock().unwrap().execute_batch(
            "UPDATE exams SET started_at = datetime('now','localtime','-1 hour') WHERE id = 1;"
        ).unwrap();
        let answer = ExamAnswerReq { question_id:1, answer:"甲;乙".into() };
        assert!(save_answer(State(st.clone()), Path(1), Json(answer)).await.is_err());
        let answers = serde_json::from_str(r#"{"1":"甲;乙"}"#).unwrap();
        let req = SubmitReq { answers: Some(answers) };
        let report = submit(State(st), Path(1), Json(req)).await.unwrap_or_else(|e| panic!("{}", e.message)).0;
        assert_eq!(report["correct_count"], 1);
        assert_eq!(report["score"], 50.0);
        assert_eq!(report["accuracy"], 100.0);
        assert_eq!(report["incomplete_ids"], json!([1]));
        assert_eq!(report["unanswered_ids"], json!([1]));
        assert_eq!(report["wrong_ids"], json!([]));
    }

    #[tokio::test]
    async fn omitted_items_keep_their_weight_but_only_a_real_mistake_affects_learning() {
        let st = fixture();
        st.db.lock().unwrap().execute_batch(
            "INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES
                (1,'multiple','多选','A,C',''),(1,'word_bank','选词','A;B',''),
                (1,'translation','空译文','one',''),(1,'translation','有效译文','two','');
             UPDATE exams SET question_ids='[1,2,3,4,5,6]',
                report='{\"custom\":{\"points\":{\"fill\":10,\"judge\":5,\"multiple\":5,\"word_bank\":10,\"translation\":15}}}';"
        ).unwrap();
        let req = SubmitReq { answers: Some(serde_json::from_value(json!({
            "1":"；", "2":"对", "3":"A", "4":"A， ", "5":"　 ", "6":"two"
        })).unwrap()) };
        let report = submit(State(st.clone()), Path(1), Json(req)).await.unwrap().0;
        assert_eq!(report["score"], 5.0);
        assert_eq!(report["max_score"], 60.0);
        assert_eq!(report["pending"], 1);
        assert_eq!(report["translations"].as_array().unwrap().len(), 1);
        assert_eq!(report["unanswered_ids"], json!([1,4,5]));
        assert_eq!(report["incomplete_ids"], json!([4]));
        assert_eq!(report["wrong_ids"], json!([3]));
        assert_eq!(report["wrong_list"].as_array().unwrap().len(), 1);
        assert_eq!(report["graded_count"], 2);
        assert_eq!(report["graded_correct"], 1);
        assert_eq!(report["accuracy"], 50.0);
        let mark = |id| Json(serde_json::from_value(json!({"question_id":id,"points":15})).unwrap());
        assert!(paper::assess(State(st.clone()), Path(1), mark(5)).await.is_err());
        let final_report = paper::assess(State(st.clone()), Path(1), mark(6)).await.unwrap().0;
        assert_eq!(final_report["score"], 20.0);
        assert_eq!(final_report["pending"], 0);
        assert_eq!(final_report["graded_count"], 3);
        assert_eq!(final_report["accuracy"], 66.7);
        let db = st.db.lock().unwrap();
        let ids: String = db.query_row("SELECT group_concat(question_id) FROM (SELECT question_id FROM learning_answers ORDER BY question_id)",
            [], |r| r.get(0)).unwrap();
        assert_eq!(ids, "2,3,6");
        let wrong: String = db.query_row("SELECT group_concat(question_id) FROM wrong_questions", [], |r| r.get(0)).unwrap();
        assert_eq!(wrong, "3");
    }

    #[tokio::test]
    async fn legacy_translation_assessment_preserves_the_original_score_and_snapshots() {
        let st = fixture();
        let raw = json!({
            "total":6,"correct_count":2,"objective_correct":1,"score":33.3,"pending":2,
            "wrong_ids":[1,3],"wrong_list":[
                {"id":1,"qtype":"fill","blanks":2,"user_answer":"甲;","knowledge":"合成"},
                {"id":3,"qtype":"multiple","user_answer":"A","knowledge":"合成"}
            ],
            "translations":[
                {"id":4,"qtype":"translation","user_answer":"　","points":null},
                {"id":5,"qtype":"translation","user_answer":"","points":15},
                {"id":6,"qtype":"translation","user_answer":"two","points":null,"fingerprint":"fp6"}
            ],
            "by_type":[{"name":"填空","total":1,"correct":0},{"name":"多选","total":1,"correct":0},
                       {"name":"翻译","total":1,"correct":1}],
            "by_knowledge":[{"name":"合成","total":2,"correct":0}]
        });
        {
            let db = st.db.lock().unwrap();
            db.execute("INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at)
                VALUES(6,1,'translation','合成','two','fp6','')", []).unwrap();
            db.execute("UPDATE exams SET status='submitted',score=33.3,report=?1", [raw.to_string()]).unwrap();
        }
        let list = history(State(st.clone()), Query(HistoryQuery::default())).await.unwrap().0;
        assert_eq!(list["exams"][0]["pending"], 1);
        let displayed = detail(State(st.clone()), Path(1)).await.unwrap().0;
        let old = &displayed["report"];
        assert_eq!(old["score"], 33.3);
        assert_eq!(old["correct_count"], 2);
        assert_eq!(old["graded_correct"], 1);
        assert_eq!(old["accuracy"], 50.0);
        assert_eq!(old["pending"], 1);
        assert_eq!(old["incomplete_ids"], json!([1]));
        assert_eq!(old["wrong_ids"], json!([3]));
        assert_eq!(old["by_knowledge"][0]["total"], 1);
        assert_eq!(old["by_type"], json!([{"name":"多选","total":1,"correct":0}]));
        let mark = |id| Json(serde_json::from_value(json!({"question_id":id,"points":15})).unwrap());
        assert!(paper::assess(State(st.clone()), Path(1), mark(4)).await.is_err());
        let result = paper::assess(State(st.clone()), Path(1), mark(6)).await.unwrap().0;
        assert_eq!(result["score"], 50.0);
        assert_eq!(result["correct_count"], 3);
        assert_eq!(result["graded_correct"], 2);
        assert_eq!(result["accuracy"], 66.7);
        assert_eq!(result["pending"], 0);
        let list = history(State(st.clone()), Query(HistoryQuery::default())).await.unwrap().0;
        assert_eq!(list["exams"][0]["pending"], 0);
        let data: String = st.db.lock().unwrap().query_row("SELECT report FROM exams WHERE id=1", [], |r| r.get(0)).unwrap();
        let stored: Value = serde_json::from_str(&data).unwrap();
        assert_eq!(stored["wrong_list"], raw["wrong_list"]);
        assert_eq!(stored["translations"][0], raw["translations"][0]);
        assert_eq!(stored["translations"][1], raw["translations"][1]);
    }

    #[test]
    fn legacy_filter_keeps_wrong_formats_and_uncertain_snapshots() {
        let mut report = json!({
            "total":8, "correct_count":0, "score":0, "wrong_ids":[1,2,3,4,5,6,7,8],
            "wrong_list":[
                {"id":1,"qtype":"fill","blanks":1,"user_answer":"甲;乙"},
                {"id":2,"qtype":"fill","blanks":2,"user_answer":"甲;;乙"},
                {"id":3,"qtype":"word_bank","blanks":2,"user_answer":"A，B，C"},
                {"id":4,"qtype":"fill","answer":"甲;乙","user_answer":"甲;"},
                {"id":5,"qtype":"fill","user_answer":"甲;"},
                {"id":6,"qtype":"multiple","user_answer":"B"},
                {"id":7,"qtype":"single"},
                {"id":8,"qtype":"word_bank","blanks":2,"user_answer":"，； "}
            ]
        });
        normalize_report(&mut report);
        assert_eq!(report["wrong_ids"], json!([1,2,3,5,6,7]));
        assert_eq!(report["wrong_list"].as_array().unwrap().len(), 6);
        assert_eq!(report["unanswered_ids"], json!([4,8]));
        assert_eq!(report["incomplete_ids"], json!([4]));
        assert_eq!(report["graded_count"], 6);
        let repeated = report.clone();
        normalize_report(&mut report);
        assert_eq!(report, repeated);
    }

    #[tokio::test]
    async fn legacy_missing_translation_text_only_excludes_ungraded_items() {
        let st = fixture();
        let raw = json!({
            "total":6, "correct_count":1, "score":16.7, "pending":3,
            "translations":[
                {"id":1,"qtype":"translation","points":null},
                {"id":2,"qtype":"translation","points":null,"user_answer":null},
                {"id":3,"qtype":"translation","points":null,"user_answer":"written"},
                {"id":4,"qtype":"translation","points":15},
                {"id":5,"qtype":"translation","points":0,"user_answer":null}
            ],
            "wrong_ids":[5,6], "wrong_list":[
                {"id":5,"qtype":"translation","points":0,"user_answer":null},
                {"id":6,"qtype":"single"}
            ]
        });
        st.db.lock().unwrap().execute(
            "UPDATE exams SET status='submitted',score=16.7,report=?1", [raw.to_string()]
        ).unwrap();
        let list = history(State(st.clone()), Query(HistoryQuery::default())).await.unwrap().0;
        assert_eq!(list["exams"][0]["pending"], 1);
        let result = detail(State(st.clone()), Path(1)).await.unwrap().0;
        let shown = &result["report"];
        assert_eq!(shown["pending"], 1);
        assert_eq!(shown["unanswered_ids"], json!([1,2]));
        assert_eq!(shown["graded_count"], 3);
        assert_eq!(shown["graded_correct"], 1);
        assert_eq!(shown["score"], 16.7);
        assert_eq!(shown["wrong_ids"], raw["wrong_ids"]);
        assert_eq!(shown["wrong_list"], raw["wrong_list"]);
        assert_eq!(shown["translations"], json!([
            raw["translations"][2], raw["translations"][3], raw["translations"][4]
        ]));
        let stored: String = st.db.lock().unwrap().query_row(
            "SELECT report FROM exams WHERE id=1", [], |r| r.get(0)
        ).unwrap();
        assert_eq!(stored, raw.to_string());
    }
}
