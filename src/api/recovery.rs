//! 删除只隐藏当前学习空间的题库。保留题号和关联表，恢复无需重建作答或覆盖笔记。
use super::{profiles, ApiError, AppState};
use axum::{extract::{Path,Query,State}, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json,Value};

pub(super) fn init(db:&Connection)->rusqlite::Result<()> {
    if db.table_exists(None,"question_trash")? {return Ok(());}
    if !db.table_exists(None,"local_trash")? {
        db.execute_batch("
        CREATE TABLE local_trash(uid INTEGER NOT NULL,bank INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
            removed TEXT NOT NULL,PRIMARY KEY(uid,bank));
        CREATE INDEX trash_bank ON local_trash(bank);
        CREATE TABLE import_previous(uid INTEGER NOT NULL,job INTEGER NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
            qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE, fields TEXT NOT NULL,
            expected TEXT,PRIMARY KEY(job,qid));
        CREATE INDEX previous_question ON import_previous(qid);
        DROP VIEW IF EXISTS available_questions;
        DROP VIEW IF EXISTS available_import_jobs;
        DROP VIEW IF EXISTS available_banks;
        CREATE VIEW visible_trash AS SELECT * FROM local_trash WHERE uid=(SELECT uid FROM study_current);
        CREATE VIEW available_banks AS SELECT * FROM banks b
            WHERE (b.source<>'plaza' OR (SELECT uid FROM study_current)>0)
            AND NOT EXISTS(SELECT 1 FROM visible_trash t WHERE t.bank=b.id);
        CREATE VIEW available_import_jobs AS
            SELECT j.*,COALESCE(b.name,'') AS bank_name FROM import_jobs j LEFT JOIN banks b ON b.id=j.bank_id
            WHERE (COALESCE(b.source,j.source_type)<>'plaza' OR (SELECT uid FROM study_current)>0)
            AND NOT EXISTS(SELECT 1 FROM visible_trash t WHERE t.bank=j.bank_id);
        ")?;
    }
    // 2.0 已有整库回收站。只替换查询视图，不迁移、重排或复制题目和学习记录。
    db.execute_batch("
        CREATE TABLE question_trash(
            uid INTEGER NOT NULL, qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            removed TEXT NOT NULL, PRIMARY KEY(uid,qid)) WITHOUT ROWID;
        CREATE INDEX trashed_question ON question_trash(qid);
        CREATE INDEX trashed_order ON question_trash(uid,removed DESC,qid DESC);
        DROP VIEW IF EXISTS available_questions;
        DROP VIEW IF EXISTS visible_answers;
        CREATE VIEW bank_questions AS
            SELECT q.*,b.name AS bank_name FROM questions q JOIN available_banks b ON b.id=q.bank_id;
        CREATE VIEW visible_question_trash AS
            SELECT t.qid,t.removed,q.bank_id,q.bank_name,q.qtype,q.stem
            FROM question_trash t CROSS JOIN bank_questions q ON q.id=t.qid
            WHERE t.uid=(SELECT uid FROM study_current);
        CREATE VIEW available_questions AS SELECT * FROM bank_questions
            WHERE id NOT IN (SELECT qid FROM question_trash WHERE uid=(SELECT uid FROM study_current));
        CREATE VIEW visible_answers AS SELECT * FROM learning_answers
            WHERE bank_id IN (SELECT id FROM available_banks)
            AND question_id NOT IN (SELECT qid FROM question_trash WHERE uid=(SELECT uid FROM study_current));
        CREATE VIEW visible_wrongs AS SELECT * FROM wrong_questions
            WHERE bank_id IN (SELECT id FROM available_banks)
            AND question_id NOT IN (SELECT qid FROM question_trash WHERE uid=(SELECT uid FROM study_current));
    ")
}

// 已组卷的题目和同步事件仍按原编号处理。普通详情、练习和新组卷只读 available_questions。
pub(super) fn stored_question(db:&Connection,id:i64)->rusqlite::Result<Option<crate::models::QRow>> {
    db.prepare_cached(&format!("{} WHERE q.id=?1",crate::db::BANK_Q_SELECT))?
        .query_row([id],crate::db::map_q).optional()
}

pub(super) const UPLOAD_PAUSED:&str="此题库有题目暂存在单题回收站。请先恢复，再上传或备份。";
pub(super) fn has_hidden(db:&Connection,bank:i64)->rusqlite::Result<bool> {
    db.prepare_cached("SELECT 1 FROM visible_question_trash WHERE bank_id=?1 LIMIT 1")?.exists([bank])
}

#[derive(serde::Deserialize)]
pub struct QuestionPage {
    bank_id:Option<i64>,
    #[serde(default)] offset:u32,
}
pub async fn question_trash(State(st):State<AppState>,Query(page):Query<QuestionPage>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let bank=page.bank_id.unwrap_or(0);
    let total:i64=db.prepare_cached("SELECT count(*) FROM visible_question_trash WHERE ?1=0 OR bank_id=?1")?
        .query_row([bank],|r|r.get(0))?;
    const SIZE:i64=24;
    let offset=if i64::from(page.offset)<total {i64::from(page.offset)} else {(total-1).max(0)/SIZE*SIZE};
    let items=db.prepare_cached("SELECT qid,bank_id,bank_name,qtype,stem,removed FROM visible_question_trash
        WHERE ?1=0 OR bank_id=?1 ORDER BY removed DESC,qid DESC LIMIT ?2 OFFSET ?3")?
        .query_map(params![bank,SIZE,offset],|r|{
            let kind:String=r.get(3)?;
            let text:String=r.get(4)?;
            let stem=crate::english::split(&kind,&text).1;
            let preview=stem.chars().take(140).collect::<String>();
            Ok(json!({"id":r.get::<_,i64>(0)?,"bank_id":r.get::<_,i64>(1)?,
                "bank_name":r.get::<_,String>(2)?,"qtype":kind,"stem":preview,"removed":r.get::<_,String>(5)?}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(json!({"items":items,"total":total,"limit":SIZE,"offset":offset})))
}

pub async fn restore_question(State(st):State<AppState>,Path(id):Path<i64>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let n=db.execute("DELETE FROM question_trash WHERE uid=(SELECT uid FROM study_current) AND qid=?1
        AND EXISTS(SELECT 1 FROM bank_questions WHERE id=?1)",[id])?;
    if n==0{return Err(ApiError::not_found("题目不在当前回收站中，请检查原题库是否已恢复。"));}
    Ok(Json(json!({"ok":true,"id":id})))
}

pub async fn hide(State(st):State<AppState>,Path(id):Path<i64>)->Result<Json<Value>,ApiError>{
    let c=st.db.lock().unwrap();
    let tx=c.unchecked_transaction()?;
    let count=tx.execute("INSERT INTO local_trash SELECT (SELECT uid FROM study_current),id,datetime('now','localtime')
        FROM available_banks WHERE id=?1",[id])?;
    if count==0{return Err(ApiError::not_found("题库不存在"));}
    tx.execute("DELETE FROM shares WHERE bank_id=?1",[id])?;
    tx.execute("UPDATE banks SET share_code=NULL WHERE id=?1",[id])?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

pub async fn restore(State(st):State<AppState>,Path(id):Path<i64>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let n=db.execute("DELETE FROM local_trash WHERE bank=?1 AND uid=(SELECT uid FROM study_current)",[id])?;
    if n==0{return Err(ApiError::not_found("当前空间没有这份题库"));}
    Ok(Json(json!({"ok":true})))
}

pub(super) enum Removal {
    Bank,
    Batch(i64),
}

/// 题目在各学习空间共用。只检查实际将删除的题号，防止外键级联清掉其他空间的记录。
pub(super) fn ensure_exclusive(db:&Connection, bank:i64, scope:Removal)->Result<(),ApiError>{
    let (filter,id,whole) = match scope {
        Removal::Batch(job) => ("import_batch_id=?3",job,db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM questions WHERE bank_id=?1 AND import_batch_id IS NOT ?2)",
            params![bank,job],|r|r.get(0))?),
        Removal::Bank => ("bank_id=?3",bank,true),
    };
    let other:bool=db.query_row(&format!("WITH targets AS (
            SELECT id FROM questions WHERE bank_id=?1 AND {filter}
        ) SELECT
        (?4 AND (
            EXISTS(SELECT 1 FROM bank_links WHERE bank_id=?1 AND uid<>?2 AND source='cloud') OR
            EXISTS(SELECT 1 FROM bank_auto WHERE bank_id=?1 AND uid<>?2)
        )) OR
        ((?4 OR EXISTS(SELECT 1 FROM targets)) AND
            EXISTS(SELECT 1 FROM local_trash WHERE bank=?1 AND uid<>?2)) OR
        EXISTS(SELECT 1 FROM targets t WHERE
            EXISTS(SELECT 1 FROM study_saved_marks WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_saved_answer_records WHERE question_id=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_saved_wrong_questions WHERE question_id=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_omission_history WHERE question_id=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_events WHERE qid=t.id AND account<>?2) OR
            EXISTS(SELECT 1 FROM answer_context WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM question_trash WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM night_review WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM review_flags WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_media WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM import_previous WHERE qid=t.id AND uid<>?2) OR
            EXISTS(SELECT 1 FROM study_cards WHERE peer=t.id AND uid<>?2)
        ) OR
        EXISTS(SELECT 1 FROM study_saved_exams e WHERE e.bank_id=?1 AND e.uid<>?2
            AND CASE WHEN ?4 OR NOT json_valid(e.question_ids) THEN 1 ELSE
                EXISTS(SELECT 1 FROM json_each(e.question_ids) j WHERE j.value IN (SELECT id FROM targets)) END)"),
        params![bank,profiles::current(db)?,id,whole],|r|r.get(0))?;
    if other{return Err(ApiError::conflict("其他学习空间仍在使用这些内容，暂时无法删除。"));}
    Ok(())
}

/// 清理须手动确认。其他学习空间仍有记录或备份关联时禁止物理删除。
pub async fn purge(State(st):State<AppState>,Path(id):Path<i64>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let tx=db.unchecked_transaction()?;
    let eligible:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM visible_trash
        WHERE bank=?1 AND removed<=datetime('now','localtime','-30 days'))",[id],|r|r.get(0))?;
    if !eligible{return Err(ApiError::bad("只可清理本空间已保留 30 天的题库。"));}
    ensure_exclusive(&tx,id,Removal::Bank)?;
    tx.execute("DELETE FROM exams WHERE bank_id=?1",[id])?;
    tx.execute("DELETE FROM banks WHERE id=?1",[id])?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

// 只保存覆盖实际改动的题目字段，绝不快照个人标记、答案记录或题库其他内容。
pub(super) const FIELDS:&str="qtype,stem,options,answer,explanation,chapter,knowledge,difficulty,tags,source";
pub(super) fn snapshot(db:&Connection,job:i64,qid:i64)->rusqlite::Result<()>{
    db.prepare_cached(&format!("INSERT INTO import_previous(uid,job,qid,fields)
        SELECT (SELECT uid FROM study_current),?1,id,json_array({FIELDS}) FROM questions
        WHERE id=?2 AND import_batch_id IS NOT ?1 ON CONFLICT(job,qid) DO NOTHING"))?
        .execute(params![job,qid])?;
    Ok(())
}
pub(super) fn finish(db:&Connection,job:i64)->rusqlite::Result<()>{
    db.execute(&format!("UPDATE import_previous SET expected=(SELECT json_array({FIELDS})
        FROM questions WHERE id=qid) WHERE job=?1"),[job])?;
    db.execute("DELETE FROM import_previous WHERE job=?1 AND fields=expected",[job])?;
    Ok(())
}

pub async fn rollback(State(st):State<AppState>,Path(job):Path<i64>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let tx=db.unchecked_transaction()?;
    if tx.prepare_cached("SELECT 1 FROM available_import_jobs WHERE id=?1 AND json_extract(report,'$.atomic_undo')=1")?.exists([job])? {
        return Err(ApiError::conflict("这批题需在导入记录中一起撤销，以免只恢复部分内容。"));
    }
    let n=restore_fields(&tx,job,None)?;
    tx.commit()?;
    Ok(Json(json!({"restored":n})))
}

pub(super) fn restore_fields(tx:&Connection,job:i64,expected:Option<i64>)->Result<usize,ApiError>{
    let uid=profiles::current(tx)?;
    let count:i64=tx.query_row("SELECT count(*) FROM import_previous WHERE job=?1 AND uid=?2",params![job,uid],|r|r.get(0))?;
    if expected.is_some_and(|n|n!=count){return Err(ApiError::conflict("覆盖前的记录不完整，已取消整批撤销。"));}
    if count==0{return Err(ApiError::not_found("本次导入没有可恢复的旧内容"));}
    let values=FIELDS.split(',').enumerate().map(|(i,_)|format!("json_extract(p.fields,'$[{i}]')"))
        .collect::<Vec<_>>().join(",");
    let n=tx.execute(&format!("UPDATE questions AS q SET ({FIELDS})=({values}) FROM import_previous p
        WHERE p.qid=q.id AND p.job=?1 AND p.uid=?2 AND json_array({FIELDS})=p.expected
        AND q.bank_id IN (SELECT id FROM available_banks)"),params![job,uid])?;
    if n as i64!=count{return Err(ApiError::conflict("题目已再次修改或题库不可用，已取消整批恢复。"));}
    tx.execute("DELETE FROM import_previous WHERE job=?1 AND uid=?2",params![job,uid])?;
    tx.execute("UPDATE banks SET updated_at=datetime('now','localtime') WHERE id=(SELECT bank_id FROM import_jobs WHERE id=?1)",[job])?;
    Ok(n)
}

pub async fn overview(State(st):State<AppState>)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let uid=profiles::current(&db)?;
    let mut stmt=db.prepare(
        "SELECT b.id,b.name,t.removed,datetime(t.removed,'+30 days'),t.removed<=datetime('now','localtime','-30 days'),
              count(q.id),coalesce(sum(length(CAST(q.stem||q.options||q.answer||q.explanation AS blob))),0)
         FROM visible_trash t JOIN banks b ON b.id=t.bank LEFT JOIN questions q ON q.bank_id=b.id
         GROUP BY t.bank ORDER BY t.removed DESC")?;
    let trash=stmt.query_map([],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,
        "removed":r.get::<_,String>(2)?,"expires":r.get::<_,String>(3)?,"ready":r.get::<_,bool>(4)?,
        "count":r.get::<_,i64>(5)?,"bytes":r.get::<_,i64>(6)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut stmt=db.prepare("SELECT p.job,b.name,j.created_at,count(*) FROM import_previous p
        JOIN available_import_jobs j ON j.id=p.job JOIN available_banks b ON b.id=j.bank_id
        WHERE p.uid=?1 AND COALESCE(json_extract(j.report,'$.atomic_undo'),0)=0
        GROUP BY p.job ORDER BY p.job DESC")?;
    let versions=stmt.query_map([uid],|r|Ok(json!({"job":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,
        "at":r.get::<_,String>(2)?,"count":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut stmt=db.prepare("SELECT b.id,b.name,b.source,l.remote_id,l.content_stamp=s.stamp
        FROM available_banks b LEFT JOIN bank_stamps s ON s.bank_id=b.id
        LEFT JOIN bank_links l ON l.bank_id=b.id AND l.uid=?1 AND l.source='cloud'
        ORDER BY b.updated_at DESC")?;
    let banks=stmt.query_map([uid],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,
        "source":r.get::<_,String>(2)?,"linked":r.get::<_,Option<i64>>(3)?.is_some(),
        "current":r.get::<_,Option<bool>>(4)?.unwrap_or(false)})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let (drafts,reports,pending,questions):(i64,i64,i64,i64)=db.query_row("SELECT
        (SELECT count(*) FROM exams WHERE status='ongoing'),(SELECT count(*) FROM exams WHERE status='submitted'),
        (SELECT count(*) FROM study_events WHERE account=?1 AND pending=1 AND omitted=0),
        (SELECT count(*) FROM available_questions)",[uid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    let trashed_questions:i64=db.query_row("SELECT count(*) FROM visible_question_trash",[],|r|r.get(0))?;
    Ok(Json(json!({"banks":banks,"trash":trash,"trashed_questions":trashed_questions,"versions":versions,"drafts":drafts,
        "reports":reports,"pending":pending,"questions":questions})))
}

#[cfg(test)]
#[tokio::test]
async fn deletion_checks_only_the_targeted_questions() {
    use super::{banks::delete_question, import_api::undo};
    use std::sync::{Arc, Mutex};

    let db = crate::db::open(":memory:");
    db.execute_batch("
        INSERT INTO banks(name,created_at,updated_at) VALUES('共享题库','','');
        INSERT INTO import_jobs(bank_id,created_at) VALUES(1,''),(1,'');
        INSERT INTO questions(bank_id,qtype,stem,answer,created_at,import_batch_id) VALUES
            (1,'judge','配图题','对','',1),(1,'judge','普通题','错','',2),
            (1,'judge','旧笔记题','对','',NULL),(1,'judge','普通题二','错','',NULL);
        INSERT INTO study_photos(jpeg) VALUES(x'FFD8FFD9');
        INSERT INTO study_media VALUES(1,8,'stem',1);
        INSERT INTO study_saved_marks VALUES(8,3,0,'未作答也要保留的笔记');
    ").unwrap();
    let st = AppState { db: Arc::new(Mutex::new(db)), cloud_token: None };
    let state = || State(st.clone());
    assert_eq!(undo(state(),Path(1)).await.unwrap_err().status,409);
    // 单题移入本机回收站不会触及另一个账号的笔记，仍保留永久删除保护。
    assert_eq!(delete_question(state(),Path(3)).await.unwrap().0["ok"],true);
    assert_eq!(delete_question(state(),Path(3)).await.unwrap_err().status,404);
    {
        let db=st.db.lock().unwrap();
        assert!(crate::db::get_q(&db,3).unwrap().is_none());
        profiles::switch(&db,8).unwrap();
        assert_eq!(crate::db::get_q(&db,3).unwrap().unwrap().note,"未作答也要保留的笔记");
    }
    assert_eq!(restore_question(state(),Path(3)).await.unwrap_err().status,404);
    profiles::switch(&st.db.lock().unwrap(),0).unwrap();
    assert_eq!(restore_question(state(),Path(3)).await.unwrap().0["ok"],true);
    assert_eq!(undo(state(),Path(2)).await.unwrap().0["removed"],1);
    assert_eq!(delete_question(state(),Path(4)).await.unwrap().0["ok"],true);
    {
        let db = st.db.lock().unwrap();
        db.execute_batch("DELETE FROM study_saved_marks;
            INSERT INTO local_trash VALUES(0,1,datetime('now','localtime','-31 days'));").unwrap();
    }
    // 仅剩其他空间的图片或单题回收记录也要拦截。
    assert_eq!(purge(state(),Path(1)).await.unwrap_err().status,409);
    let changed = st.db.lock().unwrap().execute("UPDATE study_media SET uid=0 WHERE uid=8",[]).unwrap();
    assert_eq!(changed,1);
    st.db.lock().unwrap().execute("INSERT INTO question_trash VALUES(8,4,'')",[]).unwrap();
    assert_eq!(purge(state(),Path(1)).await.unwrap_err().status,409);
    st.db.lock().unwrap().execute("DELETE FROM question_trash WHERE uid=8",[]).unwrap();
    assert_eq!(purge(state(),Path(1)).await.unwrap().0["ok"],true);
}
