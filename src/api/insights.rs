//! 仅在用户查看学习分析时扫描有效作答。首页和切题均不调用。
use super::{ApiError, AppState};
use axum::{
    extract::{Query, State},
    Json,
};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
pub struct Scope {
    bank_id: Option<i64>,
    #[serde(default)]
    traps_only: bool,
}

pub async fn summary(
    State(st): State<AppState>,
    Query(filter): Query<Scope>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    if let Some(bank) = filter.bank_id {
        if !db
            .prepare_cached("SELECT 1 FROM available_banks WHERE id=?1")?
            .exists([bank])?
        {
            return Err(ApiError::not_found("题库不存在"));
        }
    }
    // 今日排程无需计算所有历史作答的首次 / 重复拆分。
    if filter.traps_only {
        return Ok(Json(json!({"traps":traps(&db, filter.bank_id)?})));
    }
    Ok(Json(report(&db, filter.bank_id)?))
}

fn report(db: &Connection, bank: Option<i64>) -> rusqlite::Result<Value> {
    // 按实际作答时间而非同步入库顺序分组。同一秒的本地事件用记录序号打破平局。
    let mut stmt = db.prepare_cached(
        "WITH ordered AS (
            SELECT is_correct, row_number() OVER (
              PARTITION BY bank_id,question_id ORDER BY answered_at,id) AS n
            FROM visible_answers WHERE (?1 IS NULL OR bank_id=?1))
         SELECT count(*) FILTER(WHERE n=1), count(*) FILTER(WHERE n=1 AND is_correct=1),
                count(*) FILTER(WHERE n>1), count(*) FILTER(WHERE n>1 AND is_correct=1)
         FROM ordered",
    )?;
    let (first, first_ok, again, again_ok): (i64, i64, i64, i64) =
        stmt.query_row([bank], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;

    let traps = traps(db, bank)?;
    Ok(json!({"first":{"total":first,"correct":first_ok},
        "repeat":{"total":again,"correct":again_ok},"traps":traps}))
}

fn traps(db: &Connection, bank: Option<i64>) -> rusqlite::Result<Vec<Value>> {
    // 仅从有现场参考答案的选择题提取误选项；旧记录和已经改过答案的题不猜测当时的判分依据。
    let mut events = db.prepare_cached(
        "SELECT a.question_id, a.user_answer, c.reference, a.answered_at
          FROM visible_answers a JOIN answer_context c ON c.record=a.id AND c.qid=a.question_id
          JOIN available_questions q ON q.id=a.question_id AND q.answer=c.reference
          WHERE a.is_correct=0 AND c.uid=(SELECT uid FROM study_current)
            AND q.qtype IN ('single','multiple','reading','cloze','listening')
            AND (?1 IS NULL OR a.bank_id=?1) AND length(a.user_answer)<=120",
    )?;
    let mut rows = events.query([bank])?;
    let mut counts: BTreeMap<(i64, char), (usize, String)> = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let id = row.get::<_, i64>(0)?;
        let selected = row.get::<_, String>(1)?.to_ascii_uppercase();
        let answer = row.get::<_, String>(2)?.to_ascii_uppercase();
        let when = row.get::<_, String>(3)?;
        for option in selected
            .chars()
            .filter(|k| k.is_ascii_uppercase() && !answer.contains(*k))
            .collect::<BTreeSet<_>>()
        {
            let counter = counts.entry((id, option)).or_default();
            counter.0 += 1;
            if counter.1 < when {
                counter.1.clone_from(&when)
            }
        }
    }
    let mut ranking: Vec<_> = counts
        .into_iter()
        .filter(|(_, (times, _))| *times >= 2)
        .collect();
    ranking.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut used = BTreeSet::new();
    let mut traps = vec![];
    for ((id, key), (times, _)) in ranking {
        if used.contains(&id) {
            continue;
        }
        let Some(q) = crate::db::get_q(db, id)? else {
            continue;
        };
        let key = key.to_string();
        if !q
            .options
            .iter()
            .any(|option| option.key.eq_ignore_ascii_case(&key))
        {
            continue;
        }
        used.insert(id);
        traps.push(
            json!({"id":id,"bank":q.bank_id,"name":q.bank_name,"key":key,
            "times":times,"stem":q.stem.chars().take(80).collect::<String>()}),
        );
        if traps.len() >= 20 {
            break;
        }
    }
    Ok(traps)
}

// 已标存疑的题连续两次正确后，次日再抽查一次。复用已有隔夜复测，不改变原掌握度。
// 这里只在真实判分事务内运行。已过期的待复测题不能被推迟，复测通过后也不能无限重排。
pub(super) fn schedule_probe(db: &Connection, id: i64) -> rusqlite::Result<()> {
    db.prepare_cached(
        "INSERT INTO night_review(uid,qid,due,sources)
         SELECT f.uid,f.qid,date('now','localtime','+1 day'),2 FROM review_flags f
         WHERE f.uid=(SELECT uid FROM study_current) AND f.qid=?1
         AND NOT EXISTS(SELECT 1 FROM night_review n WHERE n.uid=f.uid AND n.qid=f.qid
             AND (n.passed IS NULL OR (n.passed=1 AND n.sources&2>0 AND n.completed>=date(f.at))))
         AND 2=(SELECT sum(is_correct) FROM (
              SELECT is_correct FROM learning_answers a WHERE a.question_id=?1 AND a.answered_at>=f.at
              ORDER BY answered_at DESC,id DESC LIMIT 2))
         ON CONFLICT DO NOTHING",
    )?
    .execute(params![id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::review;
    fn setup() -> Connection {
        let db = crate::db::open(":memory:");
        db.execute_batch(
            r#"INSERT INTO banks(name,created_at,updated_at) VALUES('模拟','','');
          INSERT INTO questions(bank_id,qtype,stem,options,answer,created_at)
            VALUES(1,'single','选 A','[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]','A',''),
                  (1,'judge','判断','[]','对','');
          INSERT INTO review_flags(uid,qid,at) VALUES(0,1,datetime('now','localtime'));"#,
        )
        .unwrap();
        db
    }
    fn attempt(db: &Connection, ok: bool) {
        let q = crate::db::get_q(db, 1).unwrap().unwrap();
        review::record(db, &q, "order", if ok { "A" } else { "B" }, ok, 2000, None).unwrap();
    }
    #[test]
    fn first_and_again_ignore_omissions_and_do_not_expose_revised_answers() {
        let db = setup();
        for value in [false, true, false, true] {
            attempt(&db, value)
        }
        db.execute_batch("INSERT INTO answer_records(question_id,bank_id,user_answer,is_correct,answered_at,omitted)
          VALUES(2,1,'',0,'2024-01-01',1);").unwrap();
        let r = report(&db, None).unwrap();
        assert_eq!(r["first"], json!({"total":1,"correct":0}));
        assert_eq!(r["repeat"], json!({"total":3,"correct":2}));
        assert_eq!(r["traps"][0]["key"], "B");
        assert_eq!(r["traps"][0]["times"], 2);
        assert_eq!(report(&db, Some(2)).unwrap()["first"]["total"], 0);
        db.execute_batch("UPDATE questions SET answer='B' WHERE id=1")
            .unwrap();
        assert!(report(&db, None).unwrap()["traps"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    #[test]
    fn earlier_success_and_unsubmitted_exam_do_not_change_the_streak() {
        let db = setup();
        attempt(&db, true);
        db.execute(
            "UPDATE answer_records SET answered_at=datetime('now','localtime','-2 days')",
            [],
        )
        .unwrap();
        attempt(&db, true);
        assert!(!db
            .prepare("SELECT 1 FROM night_review")
            .unwrap()
            .exists([])
            .unwrap());
        db.execute("INSERT INTO answer_records(question_id,bank_id,user_answer,is_correct,answered_at,omitted)
            VALUES(1,1,'',0,datetime('now','localtime'),1)", []).unwrap();
        attempt(&db, true);
        assert!(db
            .prepare(
                "SELECT 1 FROM night_review WHERE qid=1 AND due=date('now','localtime','+1 day')"
            )
            .unwrap()
            .exists([])
            .unwrap());
        let before = report(&db, None).unwrap();
        assert_eq!(before["first"]["total"], 1);
        assert_eq!(before["repeat"]["total"], 2);
    }

    #[test]
    fn one_probe_after_two_correct_no_repeated_enrolment() {
        let db = setup();
        let n = || {
            db.query_row(
                "SELECT count(*) FROM night_review WHERE passed IS NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        attempt(&db, true);
        assert_eq!(n(), 0);
        attempt(&db, true);
        assert_eq!(n(), 1);
        attempt(&db, true);
        assert_eq!(n(), 1);
        db.execute_batch("UPDATE night_review SET due=date('now','localtime')")
            .unwrap();
        super::super::night::graded(&db, 1, true).unwrap();
        attempt(&db, true);
        assert_eq!(n(), 0);
    }
}
