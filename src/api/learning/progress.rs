//! 练习断点只同步题目顺序、已填内容和判题标记。答案与解析从本地题库还原。
use super::*;
use crate::api::{cloud, profiles};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

fn memo_scope(scope: &str) -> String {
    format!("{:x}", Sha256::digest(format!("memorize:{scope}")))
}

fn mixed_scope() -> String {
    format!("{:x}", Sha256::digest(b"study-mixed-v1"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::api) struct Position {
    account_id: i64,
    bank: i64,
    #[serde(default)]
    ids: Vec<i64>,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    index: usize,
    #[serde(default)]
    elapsed: i64,
    #[serde(default)]
    started: bool,
    #[serde(default)]
    answers: HashMap<i64, String>,
    #[serde(default)]
    graded: HashSet<i64>,
    #[serde(default)]
    clear: bool,
}
fn moved() -> ApiError {
    ApiError::bad("题库已变更，请重新开始练习。")
}

pub(in crate::api) async fn position(
    State(st): State<AppState>,
    Json(p): Json<Position>,
) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    if p.account_id != uid || p.bank < 0 || p.clear != p.ids.is_empty() || p.ids.len() > 100_000 {
        return Err(malformed());
    }
    let tx = db.unchecked_transaction()?;
    profiles::prepare(&tx)?;
    let scope = if p.bank == 0 {
        mixed_scope()
    } else {
        tx.query_row(
            "SELECT scope FROM study_refs WHERE bank=?1 LIMIT 1",
            [p.bank],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(moved)?
    };
    let scope = if p.mode == "memorize" {
        if !p.answers.is_empty() || !p.graded.is_empty() {
            return Err(malformed());
        }
        memo_scope(&scope)
    } else {
        scope
    };
    let mut order = Vec::with_capacity(p.ids.len());
    let mut work = Vec::new();
    let mut mixed = Vec::new();
    let mut indices = HashMap::new();
    if p.bank > 0 && !p.clear {
        let mut stmt = tx.prepare_cached("SELECT qid,slot FROM study_refs WHERE bank=?1")?;
        let mut rows = stmt.query([p.bank])?;
        while let Some(r) = rows.next()? {
            indices.insert(r.get::<_, i64>(0)?, r.get::<_, i64>(1)? as usize);
        }
    }
    for id in &p.ids {
        let slot = if p.bank == 0 {
            mixed.push(
                tx.prepare_cached("SELECT ref FROM study_refs WHERE qid=?1")?
                    .query_row([id], |r| r.get(0))
                    .optional()?
                    .ok_or_else(moved)?,
            );
            mixed.len() - 1
        } else {
            *indices.get(id).ok_or_else(moved)?
        };
        order.push(slot);
        if let Some(answer) = p.answers.get(id) {
            work.push((slot, answer.clone(), p.graded.contains(id)));
        }
    }
    let data = Change::Resume {
        mode: p.mode,
        index: p.index,
        elapsed: p.elapsed,
        order,
        mixed,
        work,
        label: p.label,
        started: p.started,
    };
    mirror::append(&tx, uid, None, scope.clone(), data, None)?;
    let version: String = tx.query_row(
        "SELECT eid FROM study_events WHERE account=?1 AND ref=?2 AND kind='resume'",
        params![uid, scope],
        |r| r.get(0),
    )?;
    tx.commit()?;
    Ok(Json(json!({"account_id":uid,"version":version})))
}
fn unpack(
    db: &Connection,
    scope: &str,
    event: &str,
    at: i64,
    data: Change,
) -> Result<Option<Value>, ApiError> {
    let Change::Resume {
        mode,
        index,
        elapsed,
        order,
        mixed,
        work,
        label,
        started,
    } = data
    else {
        return Ok(None);
    };
    let mut ranks = HashMap::<usize, i64>::new();
    let mut bank = 0i64;
    let resolved;
    let scope = if mode == "memorize" && scope == memo_scope(&mixed_scope()) {
        resolved = mixed_scope();
        resolved.as_str()
    } else if mode == "memorize" {
        let mut q = db.prepare_cached("SELECT DISTINCT scope FROM study_refs")?;
        let mut rows = q.query([])?;
        resolved = loop {
            let Some(row) = rows.next()? else {
                return Ok(None);
            };
            let value: String = row.get(0)?;
            if memo_scope(&value) == scope {
                break value;
            }
        };
        resolved.as_str()
    } else {
        scope
    };
    // 回收站保留同步引用，但暂不恢复相关断点。跨库练习须等全组可见，不能丢掉隐藏题的草稿。
    if scope == mixed_scope() {
        let mut stmt = db.prepare_cached(
            "SELECT r.qid FROM study_refs r JOIN available_questions q ON q.id=r.qid AND q.bank_id=r.bank WHERE r.ref=?1",
        )?;
        for key in &mixed {
            let Some(id) = stmt.query_row([key], |r| r.get::<_, i64>(0)).optional()? else {
                return Ok(None);
            };
            ranks.insert(ranks.len(), id);
        }
    } else {
        let mut stmt = db.prepare_cached(
            "SELECT r.qid,r.bank,r.slot,t.qid IS NOT NULL FROM study_refs r
             LEFT JOIN question_trash t ON t.qid=r.qid AND t.uid=(SELECT uid FROM study_current)
             WHERE r.scope=?1 AND r.bank IN (SELECT id FROM available_banks) ORDER BY r.slot",
        )?;
        let mut rows = stmt.query([scope])?;
        let mut hidden = HashSet::new();
        while let Some(r) = rows.next()? {
            let slot = r.get::<_, u32>(2)? as usize;
            if r.get::<_,bool>(3)? {hidden.insert(slot);}
            ranks.insert(slot, r.get(0)?);
            bank = r.get(1)?;
        }
        // 单题只是暂存，不走后面的云端退役槽位降级。未包含该题的断点仍可恢复。
        if bank <= 0 || (!hidden.is_empty() && order.iter().any(|slot|hidden.contains(slot))) {
            return Ok(None);
        }
    }
    if order.is_empty() {
        return Ok(Some(
            json!({"bank":bank,"version":event,"at":at,"mode":mode,"clear":true}),
        ));
    }
    let ids = order
        .iter()
        .filter_map(|slot| ranks.get(slot).copied())
        .collect::<Vec<_>>();
    let mut index = index;
    if ids.len() != order.len() {
        // 换机后新版可能不再含旧题。只有能证明该槽位已经退役时才跳过；
        // 题库还没下完、收到更高版本的新题或本机误删时，仍等待完整题库再恢复。
        let next:Option<u32>=db.query_row("SELECT next_slot FROM bank_links l WHERE bank_id=?1
            AND item_count=(SELECT count(*) FROM bank_link_items i WHERE i.bank_id=l.bank_id AND i.position>=0)",
            [bank],|r|r.get(0)).optional()?;
        let Some(next) = next else { return Ok(None) };
        if ids.is_empty()
            || order
                .iter()
                .any(|slot| !ranks.contains_key(slot) && *slot >= next as usize)
        {
            return Ok(None);
        }
        index = order
            .iter()
            .take(index)
            .filter(|slot| ranks.contains_key(slot))
            .count()
            .min(ids.len() - 1);
    }
    let mut answers = json!({});
    let mut results = json!({});
    let mut check =
        db.prepare_cached("SELECT qtype,answer,explanation FROM available_questions WHERE id=?1")?;
    for (slot, text, graded) in work {
        let Some(&qid) = ranks.get(&slot) else {
            continue;
        };
        let key = qid.to_string();
        if graded {
            let (kind, correct, explanation): (String, String, String) =
                check.query_row([qid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            let ok = if kind == "translation" {
                // 翻译可以有多种表达，断点恢复时使用作答时的自评。
                let last=db.query_row("SELECT is_correct FROM learning_answers WHERE question_id=?1 AND user_answer=?2 ORDER BY answered_at DESC,id DESC LIMIT 1",
                    rusqlite::params![qid,text.trim()],|r|r.get::<_,bool>(0));
                match last {
                    Ok(v) => v,
                    Err(rusqlite::Error::QueryReturnedNoRows) => {
                        answers[&key] = json!(text);
                        continue;
                    }
                    Err(e) => return Err(e.into()),
                }
            } else {
                crate::question::grade(&kind, &correct, &text)
            };
            results[&key] =
                json!({"is_correct":ok,"correct_answer":correct,"explanation":explanation});
        }
        answers[&key] = json!(text);
    }
    Ok(Some(
        json!({"bank":bank,"version":event,"at":at,"mode":mode,"index":index,"elapsed":elapsed,
         "ids":ids,"label":label,"started":started,"answers":answers,"results":results}),
    ))
}

pub(in crate::api) async fn positions(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    let tx = db.unchecked_transaction()?;
    profiles::prepare(&tx)?;
    let mut items = Vec::new();
    {
        let mut stmt=tx.prepare("SELECT ref,eid,stamp,data FROM study_events WHERE account=?1 AND kind='resume' ORDER BY stamp,eid")?;
        let mut rows = stmt.query([uid])?;
        while let Some(r) = rows.next()? {
            let data = serde_json::from_str(&r.get::<_, String>(3)?)?;
            if let Some(p) = unpack(
                &tx,
                &r.get::<_, String>(0)?,
                &r.get::<_, String>(1)?,
                r.get(2)?,
                data,
            )? {
                items.push(p);
            }
        }
    }
    tx.commit()?;
    Ok(Json(json!({"account_id":uid,"items":items})))
}

#[cfg(test)]
#[test]
fn trash_defers_only_affected_positions_until_restored() {
    let db = crate::db::open(":memory:");
    db.execute_batch("
        INSERT INTO banks(name,created_at,updated_at) VALUES('甲','',''),('乙','','');
        INSERT INTO questions(bank_id,qtype,stem,answer,created_at) VALUES
            (1,'judge','甲题','对',''),(2,'judge','乙题','对','');
        INSERT INTO study_refs VALUES(1,1,'a','first',0),(2,2,'b','second',0);
        INSERT INTO local_trash VALUES(0,1,datetime('now','localtime'));
    ").unwrap();
    let read = |scope: &str, mixed: Vec<String>| {
        let order = (0..mixed.len().max(1)).collect();
        unpack(&db, scope, "resume", 1, Change::Resume {
            mode: "order".into(), index: 0, elapsed: 1, order, mixed,
            work: vec![(0, "对".into(), true)], label: String::new(), started: true,
        }).unwrap()
    };
    let mixed = || read(&mixed_scope(), vec!["second".into(), "first".into()]);
    assert!(read("a", vec![]).is_none());
    assert!(mixed().is_none());
    assert_eq!(read("b", vec![]).unwrap()["ids"], json!([2]));
    db.execute("DELETE FROM local_trash", []).unwrap();
    db.execute("INSERT INTO question_trash VALUES(0,1,'')",[]).unwrap();
    assert!(read("a", vec![]).is_none());
    assert!(mixed().is_none());
    assert_eq!(read("b", vec![]).unwrap()["ids"],json!([2]));
    db.execute("DELETE FROM question_trash",[]).unwrap();
    assert_eq!(read("a", vec![]).unwrap()["answers"]["1"], "对");
    assert_eq!(mixed().unwrap()["ids"], json!([2,1]));
}
