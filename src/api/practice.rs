//! 刷题与错题本接口

use super::{split_knowledge, ApiError, AppState};
use crate::db::{self, Q_SELECT};
use crate::models::{type_rank, QRow};
use axum::extract::{Path, Query, State};
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

// 历史 reasons 可能已有文字。只解释末尾的版本标记，取消最后一项时完整还原原文。
const REASONS: &str = "\u{1f}tss:reasons:1:";

fn split_reasons(raw: &str) -> (&str, u8) {
    if let Some((text, digits)) = raw.rsplit_once(REASONS) {
        if digits.len() == 2 && digits.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(mask @ 1..=15) = digits.parse::<u8>() {
                return (text, mask);
            }
        }
    }
    (raw, 0)
}

fn stored_mask(row: &rusqlite::Row) -> rusqlite::Result<u8> {
    Ok(split_reasons(row.get_ref("stored_reasons")?.as_str().unwrap_or("")).1)
}

// 与 split_reasons 保持同一格式。按位取交集，在分页与截取练习数量之前过滤，单题只返回一次。
fn reason_filter(mask: u8, parameter: usize) -> Result<String, ApiError> {
    match mask {
        0 => Ok(format!(" AND ?{parameter}=0")),
        1..=15 => Ok(format!(
            " AND substr(w.reasons,-{}) GLOB '{REASONS}[01][0-9]'
              AND CAST(substr(w.reasons,-2) AS INTEGER) BETWEEN 1 AND 15
              AND (CAST(substr(w.reasons,-2) AS INTEGER) & ?{parameter})<>0",
            REASONS.len() + 2)),
        _ => Err(ApiError::bad("请选择有效的错因")),
    }
}

#[derive(Deserialize)]
pub struct ReasonReq {
    uid: i64,
    reason_mask: u8,
}

/// 仅在本机当前账号的有效错题上改标签，不写作答、连对、复习时间或同步事件。
pub async fn set_reasons(State(st): State<AppState>, Path(qid): Path<i64>, Json(req): Json<ReasonReq>)
    -> Result<Json<Value>, ApiError> {
    if req.reason_mask > 15 { return Err(ApiError::bad("请选择有效的错因")); }
    let c = st.db.lock().unwrap();
    if super::profiles::current(&c)? != req.uid {
        return Err(ApiError::conflict("账号已切换，请刷新后重试。"));
    }
    let old: String = c.prepare_cached(
        "SELECT w.reasons FROM wrong_questions w JOIN available_questions q ON q.id=w.question_id
         WHERE w.question_id=?1 AND w.wrong_count>0
           AND EXISTS(SELECT 1 FROM learning_answers WHERE question_id=?1 AND is_correct=0)"
    )?.query_row([qid], |r| r.get(0)).optional()?
        .ok_or_else(|| ApiError::not_found("这道题还没有答错记录"))?;
    let (text, mask) = split_reasons(&old);
    if req.reason_mask != mask {
        let value = if req.reason_mask == 0 { text.to_owned() } else {
            format!("{text}{REASONS}{:02}", req.reason_mask)
        };
        c.prepare_cached("UPDATE wrong_questions SET reasons=?1 WHERE question_id=?2")?
            .execute(params![value, qid])?;
    }
    Ok(Json(json!({"reason_mask":req.reason_mask})))
}

#[derive(Deserialize)]
pub struct StartReq {
    /// 0 或省略 = 全部题库（跨题库错题重刷用）
    pub bank_id: Option<i64>,
    pub mode: String,
    pub count: Option<usize>,
    pub knowledge: Option<String>,
    pub chapter: Option<String>,
    pub qtype: Option<String>,
    #[serde(default)]
    pub include_mastered: bool,
    /// 指定题目可用于重练某一场考试的错题。
    pub question_ids: Option<Vec<i64>>,
    #[serde(default)] pub resume: bool,
    #[serde(default)]
    pub due_only: bool,
    pub review: Option<String>,
    #[serde(default)] pub reason_mask: u8,
}

/// POST /api/practice/start —— 按模式取题（不含答案）
pub async fn start(State(st): State<AppState>, Json(req): Json<StartReq>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let bank_id = req.bank_id.unwrap_or(0);
    let targets=req.question_ids.map(|ids|serde_json::to_string(&ids)).transpose()?;
    // 只有恢复原断点时才要求题组完整。新开练习、按错因重练照常跳过暂存题。
    if let Some(ids)=targets.as_ref().filter(|_|req.resume) {
        if conn.prepare_cached("SELECT 1 WHERE (
            EXISTS(SELECT 1 FROM question_trash WHERE uid=(SELECT uid FROM study_current))
            OR EXISTS(SELECT 1 FROM visible_trash))
            AND EXISTS(SELECT 1 FROM json_each(?1) pick CROSS JOIN questions q ON q.id=pick.value
                WHERE q.id IN (SELECT qid FROM question_trash WHERE uid=(SELECT uid FROM study_current))
                   OR q.bank_id IN (SELECT bank FROM visible_trash))")?.exists([ids])? {
            return Err(ApiError::conflict("已保留断点和草稿。请先从回收站恢复这组练习中的题目或题库。"));
        }
    }
    let bank_name: String = if bank_id > 0 {
        conn.query_row("SELECT name FROM available_banks WHERE id = ?1", params![bank_id], |r| r.get(0))
            .optional()?
            .ok_or_else(|| ApiError::not_found("题库不存在"))?
    } else {
        "全部题库".to_string()
    };

    // 指定范围、分段续练和错题只解码命中的题。题号数组是一个绑定参数，不受 SQL 变量数限制。
    let mut sql = format!("{Q_SELECT} WHERE ");
    sql.push_str(if bank_id>0 { "q.bank_id=?1" } else { "?1<=0" });
    let mut args = vec![rusqlite::types::Value::Integer(bank_id)];
    if let Some(ids) = targets {
        sql.push_str(" AND q.id IN (SELECT value FROM json_each(?2))");
        args.push(ids.into());
    }
    let mode = req.mode.as_str();
    if req.reason_mask != 0 {
        if !matches!(mode, "wrong" | "memorize") {
            return Err(ApiError::bad("请选择错题重练或背错题"));
        }
        sql.push_str(&reason_filter(req.reason_mask, args.len()+1)?);
        args.push(i64::from(req.reason_mask).into());
    }
    if req.due_only {
        sql.push_str(" AND w.status='active' AND w.next_review_at<=datetime('now','localtime')");
    }
    if mode=="wrong" {
        sql.push_str(if req.review.as_deref()==Some("mastered") {" AND w.status='mastered'"}
            else if req.include_mastered {" AND w.status IN ('active','mastered')"} else {" AND w.status='active'"});
    } else if mode=="memorize" {
        sql.push_str(match req.review.as_deref().unwrap_or("") {
            "" => "",
            "wrong" => " AND w.status='active'",
            "mastered" => " AND w.status='mastered'",
            "star" => " AND q.bookmarked=1",
            "doubt" => " AND q.id IN (SELECT qid FROM review_flags WHERE uid=(SELECT uid FROM study_current))",
            _ => return Err(ApiError::bad("请选择背题范围")),
        });
    } else if mode=="doubt" {
        sql.push_str(" AND q.id IN (SELECT qid FROM review_flags WHERE uid=(SELECT uid FROM study_current))");
    }
    sql.push_str(" ORDER BY q.bank_id,q.sort_index,q.id");
    let mut marked = std::collections::HashMap::new();
    let mut qs = conn.prepare_cached(&sql)?.query_map(rusqlite::params_from_iter(&args), |r| {
        let q = db::map_q(r)?;
        if q.wrong_count > 0 && mode != "memorize" {
            let mask = stored_mask(r)?;
            if mask != 0 { marked.insert(q.id, mask); }
        }
        Ok(q)
    })?
        .collect::<rusqlite::Result<Vec<QRow>>>()?;

    if let Some(k) = req.knowledge.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        qs.retain(|q| split_knowledge(&q.knowledge).iter().any(|x| x == k));
    }
    if let Some(c) = req.chapter.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        qs.retain(|q| q.chapter == c);
    }
    if let Some(t) = req.qtype.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        qs.retain(|q| q.qtype == t);
    }

    let mut start_index = 0usize;
    let mut repaired = std::collections::HashSet::new();
    let questions: Vec<&QRow> = match mode {
        "memorize" | "doubt" => qs.iter().take(req.count.filter(|n| *n > 0).unwrap_or(qs.len())).collect(),
        "order" | "unanswered" => {
            let mut done = std::collections::HashSet::new();
            if let Some(ids) = args.get(1) {
                // 复用取题时绑定的题号。只查询这组题的有效作答和旧漏答，不把整库历史读入内存。
                // 旧事件可能还没绑定题号。用 +e.qid 避免逐题扫描空题号事件，改走 (account,ref) 索引。
                let mut stmt = conn.prepare_cached(
                    "SELECT p.value,
                        EXISTS(SELECT 1 FROM learning_answers WHERE question_id=p.value AND (?2<=0 OR bank_id=?2)),
                        CASE WHEN ?3 THEN
                            EXISTS(SELECT 1 FROM answer_records WHERE question_id=p.value AND omitted=1) OR
                            EXISTS(SELECT 1 FROM study_current c WHERE c.uid>0 AND (
                                EXISTS(SELECT 1 FROM study_events e WHERE e.qid=p.value AND e.account=c.uid AND e.omitted=1) OR
                                EXISTS(SELECT 1 FROM study_events e WHERE e.account=c.uid AND e.omitted=1
                                    AND e.ref=(SELECT ref FROM study_refs WHERE qid=p.value) AND +e.qid IS NULL)
                            ))
                        ELSE 0 END
                     FROM json_each(?1) p",
                )?;
                let mut rows = stmt.query(params![ids,bank_id,mode=="order"])?;
                while let Some(r) = rows.next()? {
                    let id = r.get::<_, i64>(0)?;
                    if r.get::<_, bool>(1)? { done.insert(id); }
                    if r.get::<_, bool>(2)? { repaired.insert(id); }
                }
            } else {
                let mut stmt = conn.prepare_cached(if bank_id > 0 {
                    "SELECT DISTINCT question_id FROM learning_answers WHERE bank_id = ?1"
                } else {
                    "SELECT DISTINCT question_id FROM learning_answers"
                })?;
                let mut rows = stmt.query(rusqlite::params_from_iter((bank_id>0).then_some(bank_id)))?;
                while let Some(r) = rows.next()? { done.insert(r.get::<_, i64>(0)?); }
            }
            if mode == "order" {
                start_index = qs.iter().position(|q| !done.contains(&q.id)).unwrap_or(0);
                qs.iter().collect()
            } else {
                let limit = req.count.filter(|&n| n > 0).unwrap_or(qs.len());
                qs.iter().filter(|q| !done.contains(&q.id)).take(limit).collect()
            }
        }
        "random" => {
            let n = match req.count { Some(0) => qs.len(), n => n.unwrap_or(20).min(qs.len()) };
            let mut drawn = crate::english::shuffled_by_chapter(
                qs.iter().map(|q| (q, q.qtype.as_str(), q.stem.as_str(), q.chapter.as_str(), q.bank_id)), n,
            );
            // 先抽足本轮题量，再稳定排序，保留同类题的随机顺序和同篇小题的原顺序。
            drawn.sort_by_key(|q| type_rank(&q.qtype));
            drawn
        }
        "wrong" => {
            let mut out: Vec<_> = qs.iter().collect();
            out.sort_by(|a, b| b.wrong_count.cmp(&a.wrong_count));
            if let Some(n) = req.count.filter(|&n| n > 0) {
                out.truncate(n);
            }
            out
        }
        _ => return Err(ApiError::bad("不支持的刷题模式")),
    };

    let total_available = questions.len();
    let list: Vec<Value> = questions.iter().map(|q| {
        let mut item = if mode == "memorize" { q.to_full() } else { q.to_public() };
        if let Some(mask) = marked.get(&q.id) {
            item["reason_mask"] = json!(mask);
        }
        if repaired.contains(&q.id) {
            item["repaired_omission"] = json!(true);
        }
        item
    }).collect();
    Ok(Json(json!({
        "bank_id": bank_id,
        "bank_name": bank_name,
        "mode": mode,
        "total_available": total_available,
        "start_index": start_index.min(total_available.saturating_sub(1)),
        "questions": list,
    })))
}

#[derive(Deserialize)]
pub struct AnswerReq {
    pub question_id: i64,
    pub answer: String,
    pub mode: Option<String>,
    pub time_ms: Option<i64>,
    pub self_check: Option<bool>,
}

// 统一核对规则，缺少译文自评时仅返回参考答案。核对过程不接触学习记录。
fn evaluate(q: &QRow, req: &AnswerReq) -> Result<Option<bool>, ApiError> {
    if !crate::question::is_complete_answer(&q.qtype, &req.answer, crate::question::blanks_count(&q.answer)) {
        return Err(ApiError::bad(match q.qtype.as_str() {
            "translation" => "请先写下自己的译文。",
            "fill" | "word_bank" => "请先填完所有空。",
            _ => "请先作答再提交。",
        }));
    }
    if q.qtype=="translation" {
        if req.answer.chars().count()>12000{return Err(ApiError::bad("译文请控制在 12000 字以内。"));}
        let Some(ok)=req.self_check else{
            return Ok(None)
        };
        Ok(Some(ok))
    }else{
        if req.self_check.is_some(){return Err(ApiError::bad("客观题请直接提交答案。"))}
        Ok(Some(crate::question::grade(&q.qtype,&q.answer,&req.answer)))
    }
}

/// 背题后的自测不进入正式作答、错题和考试统计。
pub async fn check(State(st): State<AppState>, Json(req): Json<AnswerReq>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let q = db::get_q(&conn, req.question_id)?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    let verdict = evaluate(&q, &req)?;
    Ok(Json(json!({
        "is_correct": verdict, "needs_review": verdict.is_none(),
        "answer": q.answer, "correct_answer": q.answer, "explanation": q.explanation,
    })))
}

/// POST /api/practice/answer —— 判分 + 写作答记录 + 更新错题本
pub async fn answer(State(st): State<AppState>, Json(req): Json<AnswerReq>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let tx = conn.unchecked_transaction()?;
    let q = db::get_q(&conn, req.question_id)?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    let mode = req.mode.as_deref().unwrap_or("order");
    if mode == "memorize" { return Err(ApiError::bad("背题模式不提交作答记录")); }
    let Some(is_correct) = evaluate(&q, &req)? else {
        return Ok(Json(json!({"needs_review":true,"correct_answer":q.answer,"explanation":q.explanation})))
    };
    let mode = if mode == "night" {
        super::night::graded(&conn, q.id, is_correct)?;
        "order"
    } else { mode };
    let ws = super::review::record(&conn,&q,mode,req.answer.trim(),is_correct,req.time_ms.unwrap_or(0),None)?;
    conn.execute("UPDATE banks SET updated_at = datetime('now','localtime') WHERE id = ?1", params![q.bank_id])?;
    tx.commit()?;
    Ok(Json(json!({
        "is_correct": is_correct,
        "correct_answer": q.answer,
        "explanation": q.explanation,
        "wrong_count": ws.wrong_count,
        "wrong_status": ws.status,
        "correct_streak": ws.correct_streak,
        "mastery": ws.mastery,
        "mastered_now": ws.mastered_now,
    })))
}

#[derive(Deserialize)]
pub struct WrongQuery {
    bank_id: Option<i64>,
    status: Option<String>,
    limit: Option<u32>,
    #[serde(default)] offset: u32,
    #[serde(default)] reason_mask: u8,
}

/// 带 limit 时只返回卡片摘要，题干外的材料和解析在详情按需读取。
pub async fn wrong_list(State(st): State<AppState>, Query(query): Query<WrongQuery>) -> Result<Json<Value>, ApiError> {
    let view = query.status.as_deref().unwrap_or("active");
    let bank = query.bank_id.unwrap_or(0);
    let mask = query.reason_mask;
    if view == "doubt" && mask != 0 { return Err(ApiError::bad("请在错题中筛选错因")); }
    let reasons = reason_filter(mask, 2)?;
    let c = st.db.lock().unwrap();
    let (active,mastered,due,doubt,spaced) = c.prepare_cached(&format!(
        "SELECT count(*) FILTER(WHERE w.status='active'), count(*) FILTER(WHERE w.status='mastered'),
                count(*) FILTER(WHERE w.status='active' AND w.next_review_at<=datetime('now','localtime')),
                (SELECT count(*) FROM review_flags f JOIN available_questions v ON f.qid=v.id
                  WHERE f.uid=(SELECT uid FROM study_current) AND (?1=0 OR v.bank_id=?1)),
                EXISTS(SELECT 1 FROM review_schedule WHERE uid=(SELECT uid FROM study_current))
         FROM visible_wrongs w WHERE (?1=0 OR w.bank_id=?1){reasons}"))?
        .query_row(params![bank,mask],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,
                                r.get::<_,i64>(3)?,r.get::<_,bool>(4)?)))?;
    let (total,filter) = match view {
        "active" => (active, "w.status='active'"),
        "mastered" => (mastered, "w.status='mastered'"),
        "all" => (active+mastered, "w.status IS NOT NULL"),
        "due" => (due, "w.status='active' AND w.next_review_at<=datetime('now','localtime')"),
        "doubt" => (doubt, "q.id IN (SELECT qid FROM review_flags WHERE uid=(SELECT uid FROM study_current))"),
        _ => return Err(ApiError::bad("请选择复习范围")),
    };
    let select = if query.limit.is_some() {
        "SELECT q.id,q.bank_name,q.qtype,q.stem,COALESCE(w.wrong_count,0),COALESCE(w.correct_streak,0),
            w.next_review_at,w.reasons AS stored_reasons,
            EXISTS(SELECT 1 FROM review_flags WHERE qid=q.id AND uid=(SELECT uid FROM study_current)),
            w.wrong_count>0 AND EXISTS(SELECT 1 FROM learning_answers WHERE question_id=q.id AND is_correct=0)
         FROM available_questions q LEFT JOIN wrong_questions w ON w.question_id=q.id"
    } else { Q_SELECT };
    let sql = format!("{select} WHERE {filter} AND (?1=0 OR q.bank_id=?1){reasons}
         ORDER BY w.status,w.wrong_count DESC,w.last_wrong_at DESC,q.id LIMIT ?3 OFFSET ?4");
    let limit = query.limit.map_or(-1,|n|i64::from(n.clamp(1,100)));
    let items = c.prepare_cached(&sql)?.query_map(params![bank,mask,limit,query.offset],|r|{
        let reason_mask = stored_mask(r)?;
        if query.limit.is_none() {
            let mut item = db::map_q(r)?.to_full();
            item["reason_mask"] = json!(reason_mask);
            return Ok(item);
        }
        let kind:String=r.get(2)?;
        let text:String=r.get(3)?;
        let stem=crate::english::split(&kind,&text).1;
        let end=stem.char_indices().nth(160).map_or(stem.len(),|(idx,_)|idx);
        Ok(json!({
            "id":r.get::<_,i64>(0)?, "bank_name":r.get::<_,String>(1)?, "qtype":kind, "stem":&stem[..end],
            "wrong_count":r.get::<_,i64>(4)?, "correct_streak":r.get::<_,i64>(5)?,
            "reason_mask":reason_mask, "can_mark":r.get::<_,Option<bool>>(9)?.unwrap_or(false),
            "next_review_at":r.get::<_,Option<String>>(6)?, "flagged":r.get::<_,bool>(8)?
        }))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(json!({ "items":items,"total":total,"active":active,"due":due,"mastered":mastered,
                    "doubt":doubt,"spaced":spaced })))
}

/// POST /api/wrong/{qid}/master —— 手动标记已掌握
pub async fn wrong_master(State(st): State<AppState>, Path(qid): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let tx=conn.unchecked_transaction()?;
    let n = conn.execute(
        "UPDATE wrong_questions SET status = 'mastered', mastery = 5, correct_streak = 3
         WHERE question_id = (SELECT id FROM available_questions WHERE id = ?1)",
        params![qid],
    )?;
    if n == 0 {
        return Err(ApiError::not_found("错题记录不存在"));
    }
    super::learning::wrong(&tx,qid,true)?;
    tx.commit()?;
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/wrong/{qid}/reset —— 重新激活为待复习
pub async fn wrong_reset(State(st): State<AppState>, Path(qid): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let tx=conn.unchecked_transaction()?;
    let n = conn.execute(
        "UPDATE wrong_questions SET status = 'active', mastery = 0, correct_streak = 0, next_review_at = datetime('now','localtime')
         WHERE question_id = (SELECT id FROM available_questions WHERE id = ?1)",
        params![qid],
    )?;
    if n == 0 {
        return Err(ApiError::not_found("错题记录不存在"));
    }
    super::learning::wrong(&tx,qid,false)?;
    tx.commit()?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn random_practice_groups_only_the_selected_questions() {
        let db = db::open(":memory:");
        db.execute_batch("INSERT INTO banks(name,created_at,updated_at) VALUES('混合题库','','');").unwrap();
        let kinds = ["single", "multiple", "judge", "fill", "reading", "word_bank", "cloze", "listening", "translation"];
        // 故意与展示顺序相反，且同一材料的小题在原库里并不相邻。
        for i in 0..4 {
            for kind in kinds.iter().rev() {
                let stem = crate::english::pack(kind, &format!("材料{}",i/2), &format!("第{i}题"));
                db.execute("INSERT INTO questions(bank_id,qtype,stem,chapter,answer,created_at)
                            VALUES(1,?1,?2,?3,'A','')",params![kind,stem,format!("第{}章",i/2)]).unwrap();
            }
        }
        let st = AppState { db: Arc::new(Mutex::new(db)), cloud_token: None };
        let run = |v| start(State(st.clone()), Json(serde_json::from_value(v).unwrap()));
        for (count,expected) in [(Some(1),1),(Some(10),10),(None,20),(Some(30),30),(Some(0),36),(Some(100),36)] {
            let json = run(json!({"bank_id":1,"mode":"random","count":count})).await.unwrap().0;
            let qs = json["questions"].as_array().unwrap();
            assert_eq!(qs.len(), expected);
            let mut unique = std::collections::HashSet::new();
            for q in qs {
                assert!(unique.insert(q["id"].as_i64().unwrap()));
                assert!(q.get("answer").is_none());
            }
            let rank = |q:&Value| kinds.iter().position(|k|q["qtype"]==*k).unwrap();
            assert!(qs.windows(2).all(|w| rank(&w[0]) <= rank(&w[1])));
            if expected == 36 {
                for kind in ["reading","listening","cloze","word_bank"] {
                    let ids:Vec<_> = qs.iter().filter(|q|q["qtype"]==kind).map(|q|q["id"].as_i64().unwrap()).collect();
                    assert_eq!(ids.len(),4);
                    assert!(ids.chunks_exact(2).all(|pair| pair[1] == pair[0]+9 && (pair[0]-1)/18 == (pair[1]-1)/18));
                }
            }
        }
        let filtered = run(json!({"bank_id":1,"mode":"random","chapter":"第0章","qtype":"multiple"})).await.unwrap().0;
        let qs=filtered["questions"].as_array().unwrap();
        assert_eq!(qs.len(),2);
        assert!(qs.iter().all(|q|q["qtype"]=="multiple" && q["chapter"]=="第0章"));
        for mode in ["order","memorize","unanswered"] {
            let json = run(json!({"bank_id":1,"mode":mode})).await.unwrap().0;
            assert!(json["questions"].as_array().unwrap().iter().enumerate().all(|(i,q)|q["id"]==i+1));
        }
    }

    #[tokio::test]
    async fn reasons_filter_before_paging_and_keep_attempts_private() {
        let db = db::open(":memory:");
        db.execute_batch("
            INSERT INTO banks(name,created_at,updated_at) VALUES('错因回归','','');
            WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<36)
                INSERT INTO questions(bank_id,qtype,stem,answer,created_at)
                SELECT 1,'judge','题'||i,'对','' FROM nums;
            INSERT INTO answer_records(question_id,bank_id,user_answer,answered_at,omitted)
                SELECT id,1,CASE WHEN id=35 THEN '' ELSE '错' END,'',id=35 FROM questions WHERE id<=35;
            INSERT INTO wrong_questions(question_id,bank_id,last_wrong_at,correct_streak,next_review_at,reasons)
                SELECT id,1,'',1,CASE WHEN id=1 THEN '2000-01-01' ELSE '2099-01-01' END,'旧值 03'
                FROM questions WHERE id<=35;
            UPDATE wrong_questions SET status='mastered' WHERE question_id=34;
        ").unwrap();
        let st = AppState { db: Arc::new(Mutex::new(db)), cloud_token: None };
        let mark = |id,uid,reason_mask| set_reasons(State(st.clone()),Path(id),Json(ReasonReq{uid,reason_mask}));
        let list = |reason_mask,offset| wrong_list(State(st.clone()), Query(WrongQuery {
            bank_id:Some(1), status:None, limit:Some(30), offset, reason_mask,
        }));
        let run = |v| start(State(st.clone()),Json(serde_json::from_value(v).unwrap()));
        assert_eq!(list(2,0).await.unwrap().0["total"],0);
        for id in 1..=34 {
            let mask = match id { 1=>3, 33=>2, 34=>8, _=>1 };
            let _ = mark(id,0,mask).await.unwrap();
        }
        assert!(mark(1,0,16).await.is_err());
        assert!(mark(35,0,1).await.is_err()); // 仅有未答记录
        assert!(mark(36,0,1).await.is_err()); // 从未作答
        let page = list(3,30).await.unwrap().0;
        assert_eq!(page["total"],33);
        assert_eq!(page["due"],1);
        assert_eq!(page["items"].as_array().unwrap().len(),3);
        assert_eq!(page["items"][2]["id"],33);
        assert_eq!(list(0,30).await.unwrap().0["items"][3]["can_mark"],false);
        let group = run(json!({"mode":"wrong","reason_mask":2})).await.unwrap().0;
        assert_eq!(group["total_available"],2);
        assert_eq!(group["questions"][0]["reason_mask"],3);
        assert_eq!(group["questions"][1]["id"],33);
        assert_eq!(run(json!({"mode":"wrong","reason_mask":3,"question_ids":[1,1,33,34]})).await.unwrap().0["total_available"],2);
        assert_eq!(run(json!({"mode":"memorize","reason_mask":8,"review":"mastered"})).await.unwrap().0["questions"][0]["id"],34);
        super::super::profiles::switch(&st.db.lock().unwrap(),42).unwrap();
        assert_eq!(list(3,0).await.unwrap().0["total"],0);
        assert!(mark(1,0,4).await.is_err());
        super::super::profiles::switch(&st.db.lock().unwrap(),0).unwrap();
        assert_eq!(list(2,0).await.unwrap().0["items"][0]["reason_mask"],3);
        let _ = mark(1,0,0).await.unwrap();
        assert_eq!(list(2,0).await.unwrap().0["total"],1);
        let db=st.db.lock().unwrap();
        assert!(db.query_row("SELECT reasons='旧值 03' AND wrong_count=1 AND correct_streak=1
            AND next_review_at='2000-01-01' AND (SELECT count(*) FROM answer_records)=35
            FROM wrong_questions WHERE question_id=1",[],|r|r.get::<_,bool>(0)).unwrap());
    }

    #[tokio::test]
    async fn targeted_practice_keeps_resume_index_and_omission_evidence() {
        let db = db::open(":memory:");
        db.execute_batch("
            UPDATE study_current SET uid=7;
            INSERT INTO banks(name,created_at,updated_at) VALUES('合成','','');
            INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES
                (1,'judge','甲','对',''),(1,'judge','乙','对',''),(1,'judge','丙','对',''),(1,'judge','丁','对','');
            INSERT INTO answer_records(question_id,bank_id,answered_at,omitted) VALUES(1,1,'',0),(2,1,'',1);
            INSERT INTO study_refs VALUES(3,1,'s','c',2),(4,1,'s','d',3);
            INSERT INTO study_events(account,eid,stamp,ref,kind,data,omitted) VALUES
                (7,'e',1,'c','answer','{}',1),(8,'f',2,'d','answer','{}',1);
        ").unwrap();
        let st = AppState { db: Arc::new(Mutex::new(db)), cloud_token: None };
        let run = |mode| start(State(st.clone()),Json(serde_json::from_value(
            json!({"mode":mode,"bank_id":1,"question_ids":[1,2,3,4,4]})
        ).unwrap()));
        let result = run("order").await.unwrap().0;
        assert_eq!(result["start_index"],1);
        let rows = result["questions"].as_array().unwrap();
        assert_eq!(rows.len(),4);
        assert_eq!(rows[1]["repaired_omission"],true);
        assert_eq!(rows[2]["repaired_omission"],true);
        assert!(rows[3].get("repaired_omission").is_none());
        assert_eq!(run("unanswered").await.unwrap().0["total_available"],3);
    }

    #[tokio::test]
    async fn recall_check_never_writes_an_attempt_or_changes_the_wrong_book() {
        let db = db::open(":memory:");
        db.execute_batch("INSERT INTO banks(name,created_at,updated_at) VALUES('测试','','');
            INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES
              (1,'single','单选','A',''), (1,'fill','填空','甲;乙',''), (1,'translation','翻译','book','');").unwrap();
        let st = AppState {db: Arc::new(Mutex::new(db)),cloud_token:None};
        let req = |id, a: &str, own| Json(AnswerReq{question_id:id,answer:a.into(),mode:None,time_ms:None,self_check:own});
        let _ = answer(State(st.clone()), req(1,"B",None)).await.unwrap();
        let n = st.db.lock().unwrap().total_changes();
        let check_one = |id,a:&str,own| check(State(st.clone()),req(id,a,own));
        assert_eq!(check_one(1,"A",None).await.unwrap().0["is_correct"],true);
        assert_eq!(check_one(1,"B",None).await.unwrap().0["is_correct"],false);
        assert!(check_one(1,"B",Some(true)).await.is_err());
        assert!(check_one(2,"甲;",None).await.is_err());
        assert_eq!(check_one(2,"甲；乙",None).await.unwrap().0["is_correct"],true);
        assert_eq!(check_one(3,"books",None).await.unwrap().0["needs_review"],true);
        assert_eq!(check_one(3,"book",Some(true)).await.unwrap().0["is_correct"],true);
        assert!(check_one(4,"A",None).await.is_err());
        assert_eq!(st.db.lock().unwrap().total_changes(),n);
    }

    #[tokio::test]
    async fn incomplete_practice_never_creates_an_attempt_or_resets_a_streak() {
        let conn = db::open(":memory:");
        conn.execute_batch(
            "INSERT INTO banks(name,created_at,updated_at) VALUES('临时题库','','');
             INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES
                (1,'fill','填空','甲;乙',''), (1,'judge','判断','对',''),
                (1,'word_bank','选词','A;B',''), (1,'translation','翻译','one','');"
        ).unwrap();
        let st = AppState { db: Arc::new(Mutex::new(conn)), cloud_token: None };
        let submit = |question_id, text: &str, self_check| answer(State(st.clone()), Json(AnswerReq {
            question_id, answer: text.into(), mode: Some("wrong".into()), time_ms: None, self_check,
        }));
        assert_eq!(submit(1,"甲;丙",None).await.unwrap().0["is_correct"], false);
        assert_eq!(submit(1,"甲；乙",None).await.unwrap().0["correct_streak"], 1);
        for (id, value) in [(1,"甲;"), (1,";"), (2,"　 "), (3,"A,"), (4,"")] {
            assert!(submit(id, value, None).await.is_err());
        }
        assert!(submit(4, " ", Some(false)).await.is_err());
        assert_eq!(submit(4, "one", None).await.unwrap().0["needs_review"], true);
        assert_eq!(submit(4, "one", Some(true)).await.unwrap().0["is_correct"], true);
        let conn = st.db.lock().unwrap();
        let n: i64 = conn.query_row("SELECT count(*) FROM learning_answers", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 3);
        let wrong: (i64,i64,i64) = conn.query_row(
            "SELECT count(*),sum(wrong_count),sum(correct_streak) FROM wrong_questions", [],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(wrong, (1,1,1));
    }
}
