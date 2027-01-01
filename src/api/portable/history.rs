use super::{bad, ApiError};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Archive {
    pub(super) exams: Vec<Exam>,
    pub(super) records: Vec<Attempt>,
    errors: Vec<ErrorState>,
    marks: Vec<(i64, bool, String)>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Exam {
    id: i64,
    bank: i64,
    ids: String,
    answers: String,
    status: String,
    duration: i64,
    started: String,
    submitted: Option<String>,
    score: Option<f64>,
    report: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attempt {
    q: i64,
    mode: String,
    answer: String,
    correct: bool,
    ms: i64,
    exam: Option<i64>,
    time: String,
    reference: Option<String>,
    streak: Option<i64>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorState {
    q: i64,
    count: i64,
    streak: i64,
    mastery: i64,
    status: String,
    last: String,
    right: Option<String>,
    due: Option<String>,
    reasons: String,
}
fn rows<T, F: FnMut(&rusqlite::Row) -> rusqlite::Result<T>>(
    db: &Connection,
    sql: &str,
    f: F,
) -> rusqlite::Result<Vec<T>> {
    db.prepare(sql)?.query_map([], f)?.collect()
}

pub(super) fn collect(db: &Connection, uid: i64) -> Result<Archive, ApiError> {
    let exams=rows(db,"SELECT e.id,e.bank_id,e.question_ids,e.answers,e.status,e.duration_sec,
        e.started_at,e.submitted_at,e.score,e.report FROM exams e
        JOIN portable_banks b ON b.id=e.bank_id
        WHERE NOT EXISTS(SELECT 1 FROM json_each(e.question_ids) i
           WHERE NOT EXISTS(SELECT 1 FROM available_questions q WHERE q.id=i.value AND q.bank_id=e.bank_id))
        ORDER BY e.id",|r|Ok(Exam{id:r.get(0)?,bank:r.get(1)?,ids:r.get(2)?,answers:r.get(3)?,
            status:r.get(4)?,duration:r.get(5)?,started:r.get(6)?,submitted:r.get(7)?,score:r.get(8)?,report:r.get(9)?}))?;
    // 登录空间的作答、收藏和笔记已经有事件级去重的同步通道，禁止用本机副本重复写入。
    let mut data = Archive {
        exams,
        ..Default::default()
    };
    data.errors = rows(
        db,
        "SELECT w.question_id,w.wrong_count,w.correct_streak,w.mastery,w.status,
        w.last_wrong_at,w.last_correct_at,w.next_review_at,w.reasons FROM wrong_questions w
        JOIN available_questions q ON q.id=w.question_id
        JOIN portable_banks b ON b.id=q.bank_id
        WHERE (SELECT uid FROM study_current)=0 OR w.reasons<>''",
        |r| {
            Ok(ErrorState {
                q: r.get(0)?,
                count: r.get(1)?,
                streak: r.get(2)?,
                mastery: r.get(3)?,
                status: r.get(4)?,
                last: r.get(5)?,
                right: r.get(6)?,
                due: r.get(7)?,
                reasons: r.get(8)?,
            })
        },
    )?;
    if uid == 0 {
        data.marks = rows(
            db,
            "SELECT q.id,q.bookmarked,q.note FROM available_questions q JOIN portable_banks b
            ON b.id=q.bank_id WHERE q.bookmarked OR q.note<>''",
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        data.records=rows(db,"SELECT a.question_id,a.mode,a.user_answer,a.is_correct,a.time_ms,a.exam_id,
          a.answered_at,c.reference,c.streak FROM visible_answers a JOIN available_questions q ON q.id=a.question_id
          JOIN portable_banks b ON b.id=q.bank_id
          LEFT JOIN answer_context c ON c.record=a.id AND c.uid=0 AND c.qid=a.question_id
          ORDER BY a.id", |r|Ok(Attempt{q:r.get(0)?,mode:r.get(1)?,answer:r.get(2)?,correct:r.get(3)?,
          ms:r.get(4)?,exam:r.get(5)?,time:r.get(6)?,reference:r.get(7)?,streak:r.get(8)?}))?;
    }
    Ok(data)
}

fn parse<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, ApiError> {
    serde_json::from_str(text).map_err(|_| bad())
}
type Ids = HashMap<i64, i64>;
fn timestamp(s: &str) -> bool {
    s.len() == 19
        && s.bytes().enumerate().all(|(i, c)| match i {
            4 | 7 => c == b'-',
            10 => c == b' ',
            13 | 16 => c == b':',
            _ => c.is_ascii_digit(),
        })
}

type ExamOrder = HashMap<(i64, String, String, i64), i64>;
fn restore_exam(
    db: &Connection,
    ex: &Exam,
    bank: i64,
    questions: &Ids,
    owner: &Ids,
    ordinals: &mut ExamOrder,
) -> Result<Option<(i64, bool)>, ApiError> {
    if ex.id <= 0
        || !timestamp(&ex.started)
        || !(60..=18000).contains(&ex.duration)
        || !matches!(ex.status.as_str(), "ongoing" | "submitted")
        || ex.submitted.as_deref().is_some_and(|s| !timestamp(s))
    {
        return Err(bad());
    }
    let old: Vec<i64> = parse(&ex.ids)?;
    if old.is_empty()
        || old.len() > 100000
        || old.iter().copied().collect::<HashSet<_>>().len() != old.len()
    {
        return Err(bad());
    }
    if old
        .iter()
        .any(|q| questions.get(q).and_then(|n| owner.get(n)) != Some(&bank))
    {
        return Ok(None);
    }
    let map: Ids = old.iter().map(|id| (*id, questions[id])).collect();
    let order: Vec<_> = old.iter().map(|id| map[id]).collect();
    let ids = serde_json::to_string(&order)?;
    let answers: BTreeMap<i64, String> = parse(&ex.answers)?;
    let mut mapped = BTreeMap::new();
    for (q, answer) in answers {
        mapped.insert(*map.get(&q).ok_or_else(bad)?, answer);
    }
    let mut report: Value = parse(&ex.report)?;
    if !report.is_object() {
        return Err(bad());
    }
    if ex.status == "submitted" {
        let remap = |value: &mut Value| -> Result<(), ApiError> {
            let id = value.as_i64().ok_or_else(bad)?;
            *value = json!(map.get(&id).ok_or_else(bad)?);
            Ok(())
        };
        for key in ["wrong_ids", "unanswered_ids", "incomplete_ids"] {
            if let Some(row) = report.get_mut(key) {
                for v in row.as_array_mut().ok_or_else(bad)? {
                    remap(v)?;
                }
            }
        }
        for key in ["wrong_list", "translations"] {
            if let Some(row) = report.get_mut(key) {
                for v in row.as_array_mut().ok_or_else(bad)? {
                    remap(v.get_mut("id").ok_or_else(bad)?)?;
                }
            }
        }
    }
    // 同一题序和开考时间已有考试时，保留原计时、草稿及后续提交结果。
    // 开考时间精度为秒，按原卷顺序逐份匹配，避免同秒创建的两张试卷被合并。
    let n = ordinals
        .entry((bank, ex.started.clone(), ids.clone(), ex.duration))
        .or_default();
    let existing: Option<i64> = db
        .query_row(
            "SELECT id FROM exams WHERE bank_id=?1 AND started_at=?2
        AND question_ids=?3 AND duration_sec=?4 ORDER BY id LIMIT 1 OFFSET ?5",
            params![bank, ex.started, ids, ex.duration, *n],
            |r| r.get(0),
        )
        .optional()?;
    *n += 1;
    if let Some(id) = existing {
        return Ok(Some((id, false)));
    }
    db.execute("INSERT INTO exams(bank_id,question_ids,answers,status,duration_sec,started_at,submitted_at,score)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![bank,ids,serde_json::to_string(&mapped)?,ex.status,ex.duration,ex.started,ex.submitted,ex.score])?;
    let id = db.last_insert_rowid();
    if ex.status == "submitted" {
        report["bank_id"] = json!(bank);
        report["exam_id"] = json!(id);
    }
    db.execute(
        "UPDATE exams SET report=?1 WHERE id=?2",
        params![report.to_string(), id],
    )?;
    Ok(Some((id, ex.status == "ongoing")))
}

pub(super) fn apply(
    db: &Connection,
    uid: i64,
    data: Archive,
    stats: &mut Value,
) -> Result<(), ApiError> {
    let banks: Ids = serde_json::from_value(stats["banks"].clone()).map_err(|_| bad())?;
    let qmap: Ids = serde_json::from_value(stats["questions"].clone()).map_err(|_| bad())?;
    let owner: Ids = rows(
        db,
        "SELECT q.id,q.bank_id FROM available_questions q JOIN portable_banks b
            ON b.id=q.bank_id",
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?
    .into_iter()
    .collect();
    let dest = |q: &i64| {
        qmap.get(q)
            .and_then(|id| owner.get(id).map(|bank| (*id, *bank)))
    };
    let mut exams = Ids::new();
    let mut conflicts = stats["conflicts"].as_u64().unwrap_or_default();
    let mut records = 0;
    let mut fresh = Vec::new();
    let mut ordinals = ExamOrder::new();
    for ex in data.exams {
        let Some(bank) = banks.get(&ex.bank) else {
            conflicts += 1;
            continue;
        };
        let Some((id, is_new)) = restore_exam(db, &ex, *bank, &qmap, &owner, &mut ordinals)? else {
            conflicts += 1;
            continue;
        };
        if is_new {
            fresh.push(id);
        }
        if exams.insert(ex.id, id).is_some() {
            return Err(bad());
        }
    }
    if uid != 0 && !(data.records.is_empty() && data.marks.is_empty()) {
        return Err(bad());
    }
    let used:HashSet<i64>=rows(db,"SELECT DISTINCT question_id FROM answer_records UNION SELECT question_id FROM wrong_questions",
        |r|r.get(0))?.into_iter().collect();
    for (q, star, note) in data.marks {
        if let Some((id, _)) = dest(&q) {
            if note.len() > 120_000 {
                return Err(bad());
            }
            db.prepare_cached("UPDATE questions SET bookmarked=max(bookmarked,?1),note=CASE WHEN note='' THEN ?2 ELSE note END WHERE id=?3")?
              .execute(params![star,note,id])?;
        }
    }
    let mut missed = HashSet::new();
    let mut conflicts_seen = HashSet::new();
    for a in data.records {
        let Some((id, bank)) = dest(&a.q) else {
            continue;
        };
        if used.contains(&id) {
            conflicts_seen.insert(id);
            continue;
        }
        if !timestamp(&a.time) || a.mode.len() > 80 || a.ms < 0 || a.answer.trim().is_empty() {
            return Err(bad());
        }
        let ex = a.exam.and_then(|e| exams.get(&e).copied());
        db.prepare_cached("INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,time_ms,exam_id,answered_at)
           VALUES(?1,?2,?3,?4,?5,?6,?7,?8)")?
           .execute(params![id,bank,a.mode,a.answer,a.correct,a.ms,ex,a.time])?;
        if let Some(reference) = a.reference {
            let record = db.last_insert_rowid();
            db.prepare_cached(
                "INSERT INTO answer_context(record,uid,qid,reference,streak) VALUES(?1,0,?2,?3,?4)",
            )?
            .execute(params![record, id, reference, a.streak])?;
        }
        if !a.correct {
            missed.insert(id);
        }
        records += 1;
    }
    for w in data.errors {
        let Some((id, bank)) = dest(&w.q) else {
            continue;
        };
        if !matches!(w.status.as_str(), "active" | "mastered")
            || w.count <= 0
            || w.streak < 0
            || w.reasons.len() > 65536
        {
            return Err(bad());
        }
        if uid > 0 || used.contains(&id) {
            if !w.reasons.is_empty() {
                db.prepare_cached(
                    "UPDATE wrong_questions SET reasons=?1 WHERE question_id=?2 AND reasons=''",
                )?
                .execute(params![w.reasons, id])?;
            }
        } else if missed.contains(&id) {
            db.prepare_cached("INSERT INTO wrong_questions(question_id,bank_id,wrong_count,correct_streak,mastery,status,last_wrong_at,last_correct_at,next_review_at,reasons)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)")?.execute(params![id,bank,w.count,w.streak,w.mastery,w.status,w.last,w.right,w.due,w.reasons])?;
        }
    }
    stats["exams"] = json!(exams);
    stats["fresh_exams"] = json!(fresh);
    stats["records"] = json!(records);
    stats["conflicts"] = json!(conflicts + conflicts_seen.len() as u64);
    Ok(())
}
