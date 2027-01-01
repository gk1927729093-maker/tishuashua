//! 本机学习证据独立于可同步的答案事件。只有实际提交才写入快照。
use super::{profiles, ApiError, AppState};
use crate::{db, models::{QRow, WrongState}};
use axum::{extract::{Path, Query, State}, Json};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) fn init(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch("
        CREATE TABLE IF NOT EXISTS answer_context(
            record INTEGER PRIMARY KEY, uid INTEGER NOT NULL,
            qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            reference TEXT NOT NULL, streak INTEGER);
        CREATE INDEX IF NOT EXISTS context_q ON answer_context(qid);
        CREATE TABLE IF NOT EXISTS review_flags(
            uid INTEGER NOT NULL, qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            at TEXT NOT NULL, PRIMARY KEY(uid,qid));
        CREATE INDEX IF NOT EXISTS flag_question ON review_flags(qid);
        CREATE TABLE IF NOT EXISTS review_schedule(uid INTEGER PRIMARY KEY, since TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS review_periods(
            uid INTEGER NOT NULL, since TEXT NOT NULL, until TEXT NOT NULL,
            PRIMARY KEY(uid,since)) WITHOUT ROWID;
        CREATE VIEW IF NOT EXISTS spaced_periods AS
            SELECT uid,since,'9999-12-31 23:59:59' AS until FROM review_schedule
            UNION ALL SELECT uid,since,until FROM review_periods;
        CREATE INDEX IF NOT EXISTS wrong_order ON wrong_questions(status,wrong_count DESC,last_wrong_at DESC);
        CREATE INDEX IF NOT EXISTS practice_day ON answer_records(answered_at,bank_id,time_ms)
            WHERE omitted=0 AND time_ms BETWEEN 800 AND 300000;
        CREATE INDEX IF NOT EXISTS practice_history
            ON answer_records(bank_id,question_id,answered_at,id,is_correct) WHERE omitted=0;
        CREATE INDEX IF NOT EXISTS practice_misses
            ON answer_records(bank_id,question_id) WHERE omitted=0 AND is_correct=0;
    ")
}

/// 三个判分入口共用一次事务中的写入、同步排队、错题变更及现场答案。
pub(super) fn record(c: &Connection, q: &QRow, mode: &str, answer: &str,
                     correct: bool, ms: i64, exam: Option<i64>) -> Result<WrongState, ApiError> {
    let (record,at):(i64,String) = c.prepare_cached(
        "INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,time_ms,exam_id,answered_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,datetime('now','localtime')) RETURNING id,answered_at"
    )?.query_row(params![q.id,q.bank_id,mode,answer,correct,ms.max(0),exam],|r|Ok((r.get(0)?,r.get(1)?)))?;
    super::learning::answer(c,record)?;
    let state = db::apply_wrong_at(c,q,correct,&at)?;
    c.prepare_cached("INSERT INTO answer_context(record,uid,qid,reference,streak)
        SELECT ?1,uid,?2,?3,?4 FROM study_current")?
        .execute(params![record,q.id,q.answer,state.status.map(|_|state.correct_streak)])?;
    if q.flagged && correct {
        super::insights::schedule_probe(c, q.id)?;
    }
    Ok(state)
}

#[derive(Deserialize)]
pub struct Switch { enabled: bool }

pub async fn flag(State(st): State<AppState>, Path(id): Path<i64>, Json(req): Json<Switch>)
    -> Result<Json<Value>,ApiError> {
    let db = st.db.lock().unwrap();
    let uid = profiles::current(&db)?;
    if req.enabled {
        let n = db.execute("INSERT INTO review_flags(uid,qid,at)
            SELECT ?1,id,datetime('now','localtime') FROM available_questions WHERE id=?2
            ON CONFLICT(uid,qid) DO UPDATE SET at=excluded.at",params![uid,id])?;
        if n == 0 { return Err(ApiError::not_found("题目不存在")); }
    } else {
        db.execute("DELETE FROM review_flags WHERE uid=?1 AND qid=?2",params![uid,id])?;
    }
    Ok(Json(json!({"flagged":req.enabled})))
}

pub(super) fn close_period(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT OR REPLACE INTO review_periods
                SELECT uid,since,datetime('now','localtime') FROM review_schedule
                WHERE uid=(SELECT uid FROM study_current)", [])?;
    tx.execute("DELETE FROM review_schedule WHERE uid=(SELECT uid FROM study_current)", [])?;
    tx.commit()
}

pub async fn schedule(State(st): State<AppState>, Json(req): Json<Switch>) -> Result<Json<Value>,ApiError> {
    let db = st.db.lock().unwrap();
    if req.enabled {
        db.execute("INSERT OR IGNORE INTO review_schedule SELECT uid,datetime('now','localtime') FROM study_current",[])?;
    } else {
        // 关闭只影响今后的作答。迟到的同步记录必须按作答当时的模式重放。
        close_period(&db)?;
    }
    Ok(Json(json!({"spaced":req.enabled})))
}

#[derive(Deserialize,Default)]
pub struct Offset { #[serde(default)] pub(super) offset: u32 }

/// 缺少证据的旧记录保持为空，绝不用新版答案补写历史。
pub async fn history(State(st): State<AppState>, Path(id): Path<i64>, Query(page): Query<Offset>)
    -> Result<Json<Value>,ApiError> {
    let c = st.db.lock().unwrap();
    let q = db::get_q(&c,id)?.ok_or_else(||ApiError::not_found("题目不存在"))?;
    let mut stmt = c.prepare_cached(
        "SELECT a.answered_at,a.mode,a.exam_id,a.user_answer,a.is_correct,a.omitted,a.time_ms,
                d.streak,COALESCE(d.reference, CASE WHEN a.exam_id IS NOT NULL AND a.omitted=0 AND NOT a.is_correct
                THEN (SELECT json_extract(j.value,'$.answer') FROM exams e,json_each(e.report,'$.wrong_list') j
                      WHERE e.id=a.exam_id AND json_valid(e.report) AND json_extract(j.value,'$.id')=?1 LIMIT 1) END)
         FROM answer_records a LEFT JOIN answer_context d ON d.record=a.id AND d.qid=a.question_id
             AND d.uid=(SELECT uid FROM study_current)
         WHERE a.question_id=?1 ORDER BY a.answered_at DESC,a.id DESC LIMIT 31 OFFSET ?2")?;
    let mut items = stmt.query_map(params![id,page.offset],|r|Ok(json!({
        "at":r.get::<_,String>(0)?, "mode":r.get::<_,String>(1)?, "exam":r.get::<_,Option<i64>>(2)?,
        "answer":r.get::<_,String>(3)?, "correct":r.get::<_,bool>(4)?, "omitted":r.get::<_,bool>(5)?,
        "ms":r.get::<_,i64>(6)?, "streak":r.get::<_,Option<i64>>(7)?, "reference":r.get::<_,Option<String>>(8)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = items.len()>30;
    items.truncate(30);
    Ok(Json(json!({"items": items,"more":more,"reference":q.answer,"wrong":q.wrong_count,
                    "streak":q.correct_streak,"flagged":q.flagged})))
}


fn seconds_per_question(db: &Connection, bank: i64) -> rusqlite::Result<Option<i64>> {
    let mut times = db.prepare_cached("SELECT time_ms FROM visible_answers WHERE bank_id=?1
        AND time_ms BETWEEN 800 AND 300000 ORDER BY id DESC LIMIT 51")?
        .query_map([bank], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    times.sort_unstable();
    Ok(times.get(times.len()/2).map(|ms| ((ms+500)/1000).clamp(3,300)))
}

#[derive(Deserialize)]
pub struct Subject { bank_id: Option<i64> }

/// 每次都从当前学习空间当天的有效作答计算，重开和换科只读，不写累计值。
pub async fn today(State(st): State<AppState>, Query(req): Query<Subject>) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let by_bank = db.prepare_cached(
        "SELECT bank_id,sum(time_ms) FROM visible_answers
         WHERE answered_at>=date('now','localtime') AND answered_at<date('now','localtime','+1 day')
           AND time_ms BETWEEN 800 AND 300000 GROUP BY bank_id")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<std::collections::HashMap<_,_>>>()?;
    let speed = if let Some(bank) = req.bank_id {
        if !db.prepare_cached("SELECT 1 FROM available_banks WHERE id=?1")?.exists([bank])? {
            return Err(ApiError::not_found("题库不存在"));
        }
        seconds_per_question(&db, bank)?
    } else { None };
    Ok(Json(json!({"by_bank":by_bank,"seconds":speed})))
}

#[derive(Deserialize)]
pub struct QueueMode { #[serde(default)] timing: bool }

/// 计划和短练共用同一份索引。仅在本机读取材料来分组，不把题干、答案或笔记发给计划页。
pub async fn queue(State(st): State<AppState>, Path(bank): Path<i64>, Query(opts): Query<QueueMode>) -> Result<Json<Value>,ApiError> {
    use std::collections::{HashMap,HashSet};
    let db=st.db.lock().unwrap();
    let uid=profiles::current(&db)?;
    let mut stmt=db.prepare_cached(
        "SELECT q.id,q.qtype,q.chapter,
           CASE WHEN q.qtype IN ('reading','word_bank','listening','cloze') THEN q.stem ELSE '' END,
           w.wrong_count,w.next_review_at<=datetime('now','localtime'), f.qid IS NOT NULL
         FROM available_questions q
         LEFT JOIN wrong_questions w ON w.question_id=q.id AND w.status='active'
         LEFT JOIN review_flags f ON f.qid=q.id AND f.uid=?2
         WHERE q.bank_id=?1 ORDER BY q.sort_index,q.id")?;
    let mut rows=stmt.query(params![bank,uid])?;
    let mut units:Vec<Vec<i64>>=Vec::new();
    let mut articles=HashMap::new();
    let mut kinds=HashMap::new();
    let mut wrong=HashMap::new();
    let (mut due,mut doubt)=(Vec::new(),Vec::new());
    while let Some(r)=rows.next()?{
        let id:i64=r.get(0)?;
        if let Some(n)=r.get::<_,Option<i64>>(4)? {wrong.insert(id,n);}
        if r.get::<_,Option<bool>>(5)?==Some(true){due.push(id);}
        if r.get::<_,bool>(6)?{doubt.push(id);}
        let kind:String=r.get(1)?;
        if opts.timing {kinds.insert(id,kind.clone());}
        let chapter:String=r.get(2)?;
        let stem:String=r.get(3)?;
        if !stem.is_empty(){
            let text=crate::english::article(&kind,&stem,&chapter);
            if !text.is_empty(){
                let article=text.to_owned();
                let pos=*articles.entry((kind,chapter,article)).or_insert(units.len());
                if let Some(unit)=units.get_mut(pos){unit.push(id);continue;}
            }
        }
        units.push(vec![id]);
    }
    if units.is_empty(){return Err(ApiError::not_found("题库暂无可练习的题目"));}
    let mut stmt=db.prepare_cached(
        "SELECT question_id,max(answered_at)>=date('now','localtime'),min(answered_at)>=date('now','localtime') FROM visible_answers
         WHERE bank_id=?1 GROUP BY question_id")?;
    let mut done=HashSet::new();
    let mut today=Vec::new();
    let mut fresh_today=0usize;
    let mut rows=stmt.query([bank])?;
    while let Some(r)=rows.next()?{
        let id:i64=r.get(0)?;
        done.insert(id);
        if r.get::<_,bool>(1)?{today.push(id);}
        fresh_today+=usize::from(r.get::<_,bool>(2)?);
    }
    let speed=seconds_per_question(&db,bank)?;
    let mut out=json!({"units":units,"done":done,"today":today,"fresh_today":fresh_today,"wrong":wrong,"due":due,"doubt":doubt,"seconds":speed});
    if opts.timing {
        // 限定样本窗口，极少出现的题型回退到全科速度。
        let mut times:HashMap<String,Vec<i64>>=HashMap::new();
        let mut recent=db.prepare_cached(
            "SELECT question_id,time_ms FROM visible_answers WHERE bank_id=?1
             AND time_ms BETWEEN 800 AND 300000 ORDER BY id DESC LIMIT 1500")?;
        let mut r=recent.query([bank])?;
        while let Some(row)=r.next()?{
            if let Some(kind)=kinds.get(&row.get::<_,i64>(0)?){
                let sample=times.entry(kind.clone()).or_default();
                if sample.len()<51{sample.push(row.get(1)?);}
            }
        }
        let mut speeds=HashMap::new();
        for (kind,mut sample) in times {
            if sample.len()<3{continue;}
            sample.sort_unstable();
            speeds.insert(kind, ((sample[sample.len()/2]+500)/1000).clamp(3,300));
        }
        out["kinds"]=json!(kinds);
        out["by_type"]=json!(speeds);
    }
    Ok(Json(out))
}
