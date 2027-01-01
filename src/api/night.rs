//! 冲刺留下的错题和存疑题按账号去重，复测首次提交与普通作答使用同一事务。
use super::{profiles, ApiError, AppState};
use axum::{extract::State, Json};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS night_review(
           uid INTEGER NOT NULL, qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
           due TEXT NOT NULL, sources INTEGER NOT NULL CHECK(sources BETWEEN 1 AND 3),
           passed INTEGER CHECK(passed IN (0,1)), completed TEXT,
           PRIMARY KEY(uid,qid,due)) WITHOUT ROWID;
         CREATE UNIQUE INDEX IF NOT EXISTS night_open ON night_review(uid,qid) WHERE passed IS NULL;
         CREATE INDEX IF NOT EXISTS night_q ON night_review(qid);
         CREATE INDEX IF NOT EXISTS night_day ON night_review(uid,completed);",
    )
}

// 首页只需读取待复测数量，不把题号、答案或往日明细塞进题库列表。
pub(super) fn counts(db: &Connection, banks: &mut [Value]) -> rusqlite::Result<()> {
    let mut s = db.prepare_cached(
        "SELECT q.bank_id,count(*),sum(n.due<=date('now','localtime'))
         FROM night_review n JOIN available_questions q ON q.id=n.qid
         WHERE n.uid=(SELECT uid FROM study_current) AND n.passed IS NULL GROUP BY q.bank_id",
    )?;
    let mut counts = s
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                json!({
                    "total":r.get::<_,i64>(1)?, "due":r.get::<_,i64>(2)?
                }),
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    if !counts.is_empty() {
        for bank in banks {
            if let Some(value) = bank["id"].as_i64().and_then(|id| counts.remove(&id)) {
                bank["night"] = value;
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sprint {
    bank: i64,
    wrong: Vec<i64>,
    flagged: Vec<i64>,
}

fn enqueue(db: &Connection, req: &Sprint) -> Result<usize, ApiError> {
    if req.bank <= 0 || req.wrong.len() + req.flagged.len() > 100_000 {
        return Err(ApiError::bad("请按题库分批保存复测清单。"));
    }
    // 1 表示真实错题，2 表示主动存疑。未答题只有在明确标记存疑后才可进入清单。
    // 重复冲刺合并来源，已有到期日只可提前，不能将尚未完成的题推迟到明天。
    Ok(db.execute(
        "WITH requested(qid,source) AS (
            SELECT value,1 FROM json_each(?2) UNION ALL SELECT value,2 FROM json_each(?3)
         ), verified AS (
            SELECT r.qid, max(CASE WHEN r.source=1 AND w.question_id IS NOT NULL THEN 1 ELSE 0 END)
                  +max(CASE WHEN r.source=2 AND f.qid IS NOT NULL THEN 2 ELSE 0 END) AS bits
            FROM requested r JOIN available_questions q ON q.id=r.qid AND q.bank_id=?1
            LEFT JOIN wrong_questions w ON w.question_id=q.id AND EXISTS(
                 SELECT 1 FROM learning_answers a WHERE a.question_id=q.id AND a.is_correct=0)
            LEFT JOIN review_flags f ON f.qid=q.id AND f.uid=(SELECT uid FROM study_current)
            GROUP BY r.qid
         )
         INSERT INTO night_review(uid,qid,due,sources)
             SELECT (SELECT uid FROM study_current),qid,date('now','localtime','+1 day'),bits
             FROM verified WHERE bits>0
         ON CONFLICT(uid,qid) WHERE passed IS NULL DO UPDATE SET
             sources=night_review.sources | excluded.sources, due=min(night_review.due,excluded.due)",
        params![req.bank, serde_json::to_string(&req.wrong)?, serde_json::to_string(&req.flagged)?],
    )?)
}

pub async fn save(
    State(st): State<AppState>,
    Json(req): Json<Sprint>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    Ok(Json(json!({"count":enqueue(&db,&req)?})))
}

pub(super) fn graded(db: &Connection, id: i64, correct: bool) -> Result<(), ApiError> {
    let uid = profiles::current(db)?;
    let changed = db.execute(
        "UPDATE night_review SET passed=?1, completed=date('now','localtime') WHERE uid=?2
         AND qid=?3 AND due<=date('now','localtime') AND passed IS NULL",
        params![correct, uid, id],
    )?;
    if changed != 1 {
        return Err(ApiError::conflict(
            "本题尚未到期或已经复测，回到隔夜复测刷新即可。",
        ));
    }
    if !correct {
        db.execute(
            "INSERT INTO night_review(uid,qid,due,sources)
            VALUES(?1,?2,date('now','localtime','+1 day'),1)",
            params![uid, id],
        )?;
    }
    Ok(())
}

pub async fn list(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let uid = profiles::current(&db)?;
    let mut stmt=db.prepare_cached(
        "SELECT b.id,b.name,
            json_group_array(q.id) FILTER(WHERE n.passed IS NULL AND n.due<=date('now','localtime')),
            sum(n.passed IS NULL AND n.due>date('now','localtime')),
            sum(n.passed IS NULL AND n.sources&1>0),
            sum(n.passed IS NULL AND n.sources&2>0),
            count(n.passed),coalesce(sum(n.passed),0)
         FROM night_review n JOIN available_questions q ON q.id=n.qid
         JOIN available_banks b ON b.id=q.bank_id
         WHERE n.uid=?1 AND (n.passed IS NULL OR n.completed=date('now','localtime'))
         GROUP BY b.id ORDER BY min(n.due), b.id")?;
    let mut items = stmt
        .query_map([uid], |r| {
            Ok(json!({
                "bank":r.get::<_,i64>(0)?, "name":r.get::<_,String>(1)?,
                "ids":r.get::<_,String>(2)?, "later":r.get::<_,i64>(3)?,
                "wrong":r.get::<_,i64>(4)?, "flagged":r.get::<_,i64>(5)?,
                "attempted":r.get::<_,i64>(6)?, "correct":r.get::<_,i64>(7)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for item in &mut items {
        item["ids"] = serde_json::from_str(item["ids"].as_str().unwrap_or("[]"))?;
    }
    Ok(Json(json!({"items":items})))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn data() -> Connection {
        let db = crate::db::open(":memory:");
        db.execute(
            "INSERT INTO banks(name,created_at,updated_at) VALUES('冲刺练习','','')",
            [],
        )
        .unwrap();
        for id in 1..=10 {
            db.execute("INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES(1,'judge',?1,'对','')",[format!("测试 {id}")]).unwrap();
            if id <= 6 {
                let q = crate::db::get_q(&db, id).unwrap().unwrap();
                super::super::review::record(&db, &q, "order", "错", false, 2500, None).unwrap();
            }
        }
        db.execute("INSERT INTO review_flags(uid,qid,at) SELECT 0,id,'' FROM questions WHERE id BETWEEN 5 AND 8",[]).unwrap();
        db
    }
    fn sprint() -> Sprint {
        Sprint {
            bank: 1,
            wrong: vec![1, 2, 3, 4, 5, 6, 6, 9, 10],
            flagged: vec![5, 6, 7, 8, 8, 9],
        }
    }
    #[test]
    fn overlap_due_retry_and_account_scope() {
        let db = data();
        assert_eq!(enqueue(&db, &sprint()).unwrap(), 8);
        assert_eq!(enqueue(&db, &sprint()).unwrap(), 8);
        let counts_for = || {
            let mut banks = [json!({"id":1})];
            counts(&db, &mut banks).unwrap();
            banks[0]["night"].clone()
        };
        assert_eq!(counts_for(), json!({"total":8,"due":0}));
        assert!(graded(&db, 1, true).is_err());
        db.execute("UPDATE night_review SET due=date('now','localtime')", [])
            .unwrap();
        enqueue(&db, &sprint()).unwrap();
        assert_eq!(counts_for()["due"], 8);
        {
            let tx = db.unchecked_transaction().unwrap();
            graded(&tx, 3, false).unwrap();
            tx.rollback().unwrap();
        }
        assert_eq!(counts_for()["due"], 8);
        graded(&db, 1, true).unwrap();
        graded(&db, 2, false).unwrap();
        assert!(graded(&db, 2, true).is_err());
        assert_eq!(counts_for(), json!({"total":7,"due":6}));
        profiles::switch(&db, 8).unwrap();
        assert_eq!(counts_for(), Value::Null);
        assert_eq!(enqueue(&db, &sprint()).unwrap(), 0);
        assert!(graded(&db, 3, true).is_err());
        profiles::switch(&db, 0).unwrap();
        assert_eq!(counts_for()["due"], 6);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM learning_answers", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            6
        );
    }
}
