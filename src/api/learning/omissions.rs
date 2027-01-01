//! 旧版本把交卷时的空答当成了一次错误。只标记原始行，保留试卷、事件和答题明细。
//! 整个升级在 profiles::init 的同一事务里完成，包括当前空间和暂存的其他学习空间。
use super::Change;
use crate::{api::profiles, db, question};
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::collections::HashSet;

fn add_flag(db: &Connection, table: &str) -> Result<bool> {
    let found: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='omitted')",
        [table],
        |r| r.get(0),
    )?;
    if !found {
        db.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN omitted INTEGER NOT NULL DEFAULT 0"
        ))?;
    }
    Ok(!found)
}

pub(in crate::api) fn prepare(db: &Connection) -> Result<bool> {
    let records = add_flag(db, "answer_records")?;
    let events = add_flag(db, "study_events")?;
    db.execute_batch("
        CREATE VIEW IF NOT EXISTS learning_answers AS SELECT * FROM answer_records WHERE omitted=0;
        CREATE TABLE IF NOT EXISTS study_omission_history(
            uid INTEGER NOT NULL, question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            wrong_count INTEGER NOT NULL, correct_streak INTEGER NOT NULL, mastery INTEGER NOT NULL,
            status TEXT NOT NULL, last_wrong_at TEXT NOT NULL, last_correct_at TEXT, next_review_at TEXT,
            reasons TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS omission_history_question ON study_omission_history(question_id);")?;
    Ok(records || events)
}

pub(in crate::api) fn finish(db: &Connection, upgrade: bool) -> Result<()> {
    let saved = add_flag(db, "study_saved_answer_records")?;
    if upgrade || saved {
        repair(db)?;
    }
    Ok(())
}

// 远端事件不含原卷和标准答案。仅信任空串和明确留下的空位，
// 不能拿更新后的答案重新判定旧题，也不能按是否选齐标准选项数推断漏答。
pub(super) fn is_omission(kind: &str, value: &str, correct: bool, blanks: usize) -> bool {
    if value.trim().is_empty() {
        return true;
    }
    if correct || !matches!(kind, "fill" | "word_bank") {
        return false;
    }
    // 旧页面为每个空都留下位置。缺失原卷时，分隔符多余或题库空数改变
    // 均不能证明用户没做完。此时保留真实错答，只有全空占位符可以直接排除。
    let mut parts = 0;
    let mut filled = 0;
    for part in question::answer_parts(kind, value) {
        parts += 1;
        filled += usize::from(!part.trim().is_empty());
    }
    filled == 0 || (parts == blanks && filled < blanks)
}

fn repair(db: &Connection) -> Result<()> {
    let current = profiles::current(db)?;
    let mut touched = HashSet::new();
    // 兼容旧版留下的未上传事件；已回传过的事件保留 eid，避免重试再次入账。
    let mut events =
        db.prepare("SELECT seq,data FROM study_events WHERE kind='answer' AND omitted=0")?;
    let mut cursor = events.query([])?;
    while let Some(r) = cursor.next()? {
        let data: String = r.get(1)?;
        if let Ok(Change::Answer { mode, answer, .. }) = serde_json::from_str(&data) {
            if mode == "exam" && answer.trim().is_empty() {
                db.prepare_cached("UPDATE study_events SET omitted=1,pending=0 WHERE seq=?1")?
                    .execute([r.get::<_, i64>(0)?])?;
            }
        }
    }
    for (prefix, owner) in [
        ("", current.to_string()),
        ("study_saved_", "a.uid".to_owned()),
    ] {
        let mut source = db.prepare(&format!(
            "SELECT {owner},a.rowid,a.question_id,a.user_answer,a.is_correct,q.qtype,a.exam_id,a.answered_at,
             CASE WHEN EXISTS(SELECT 1 FROM bank_links b WHERE b.bank_id=q.bank_id)
                     OR EXISTS(SELECT 1 FROM study_dirty d WHERE d.bank=q.bank_id)
                  THEN 0 ELSE 1+length(q.answer)-length(replace(q.answer,';','')) END
             FROM {prefix}answer_records a JOIN questions q ON q.id=a.question_id
             WHERE a.mode='exam' AND a.omitted=0 ORDER BY a.rowid"))?;
        let mut mark = db.prepare(&format!(
            "UPDATE {prefix}answer_records SET omitted=1 WHERE rowid=?1"
        ))?;
        let mut rows = source.query([])?;
        // 在原报告存在时，以原卷的题型及空位数为准。按卷缓存，避免逐题解析整张试卷。
        let mut cache = None;
        while let Some(r) = rows.next()? {
            let uid: i64 = r.get(0)?;
            let id: i64 = r.get(2)?;
            let text: String = r.get(3)?;
            let correct: bool = r.get(4)?;
            let kind: String = r.get(5)?;
            let mut omit = is_omission(&kind, &text, correct, r.get::<_, u32>(8)? as usize);
            if !correct && !text.trim().is_empty() {
                if let Some(exam) = r.get::<_, Option<i64>>(6)? {
                    if !matches!(&cache, Some((key, _)) if *key == (uid,exam)) {
                        let sql = if prefix.is_empty() {
                            "SELECT report FROM exams WHERE id=?1 AND ?2 IS NOT NULL"
                        } else {
                            "SELECT report FROM study_saved_exams WHERE id=?1 AND uid=?2"
                        };
                        let data: Option<String> = db
                            .prepare_cached(sql)?
                            .query_row(params![exam, uid], |r| r.get(0))
                            .optional()?;
                        let mut snapshot =
                            data.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
                        let mut skipped = HashSet::new();
                        if let Some(report) = snapshot.as_mut() {
                            crate::api::exam::normalize_report(report);
                            skipped.extend(
                                report["unanswered_ids"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|v| v.as_i64()),
                            );
                        }
                        cache = Some(((uid, exam), snapshot.map(|_| skipped)));
                    }
                    if let Some((_, Some(ids))) = &cache {
                        omit = ids.contains(&id);
                    }
                }
            }
            if !omit {
                continue;
            }
            mark.execute([r.get::<_, i64>(1)?])?;
            touched.insert((uid, id));
            if uid > 0 && !text.trim().is_empty() {
                // 原卷能确认缺空，但同步事件没有空数。只关联同题、同时、相同内容的考试事件。
                db.prepare_cached(
                    "UPDATE study_events SET omitted=1,pending=0
                    WHERE account=?1 AND qid=?2 AND kind='answer' AND json_valid(data)
                    AND json_extract(data,'$.mode')='exam' AND json_extract(data,'$.date')=?3
                    AND json_extract(data,'$.answer')=?4 AND json_extract(data,'$.correct')=?5",
                )?
                .execute(params![
                    uid,
                    id,
                    r.get::<_, String>(7)?,
                    text,
                    correct
                ])?;
            }
        }
    }
    for (uid, id) in touched {
        restore_card(db, current == uid, uid, id)?;
    }
    Ok(())
}

#[derive(Default)]
struct Card {
    wrong: i64,
    streak: i64,
    last_wrong: String,
    last_correct: Option<String>,
    due_from: String,
    days: i64,
}

impl Card {
    fn answer(&mut self, correct: bool, date: String) {
        if !correct {
            self.wrong += 1;
            self.streak = 0;
            self.last_wrong = date.clone();
            self.due_from = date;
            self.days = 1;
        } else if self.wrong > 0 && self.streak < 3 {
            self.streak += 1;
            self.last_correct = Some(date.clone());
            self.due_from = date;
            self.days = db::review_step(self.streak).1;
        }
    }
    fn manual(&mut self, mastered: bool, date: String) {
        if self.wrong == 0 {
            return;
        }
        self.streak = if mastered { 3 } else { 0 };
        if !mastered {
            self.due_from = date;
            self.days = 0;
        }
    }
}

fn restore_card(db: &Connection, active: bool, uid: i64, id: i64) -> Result<()> {
    let (prefix, condition) = if active {
        ("", "question_id=?1 AND ?2 IS NOT NULL")
    } else {
        ("study_saved_", "question_id=?1 AND uid=?2")
    };
    let card_sql = format!(
        "SELECT wrong_count,status,correct_streak,next_review_at,
        next_review_at IS NOT datetime(last_wrong_at,'+1 day')
        FROM {prefix}wrong_questions WHERE {condition}"
    );
    let Some((old_count, status, old_streak, due, reset)) = db
        .prepare_cached(&card_sql)?
        .query_row(params![id, uid], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })
        .optional()?
    else {
        return Ok(());
    };
    // 本机按提交 ID 排序，避免同一秒内多次答题顺序颠倒。已登录空间优先用事件时间线。
    let mut local = Card::default();
    let mut original = Card::default();
    let mut invalid = 0;
    let mut count = 0;
    let mut stmt = db.prepare_cached(&format!(
        "SELECT is_correct,answered_at,omitted FROM {prefix}answer_records WHERE {condition} ORDER BY id"))?;
    let mut rows = stmt.query(params![id, uid])?;
    while let Some(r) = rows.next()? {
        let correct: bool = r.get(0)?;
        let when: String = r.get(1)?;
        original.answer(correct, when.clone());
        if r.get::<_, bool>(2)? {
            invalid += i64::from(!correct);
        } else {
            local.answer(correct, when);
            count += 1;
        }
    }
    // 如果旧库缺少部分历史，不能把无法追溯的真实错次一起清掉。
    if old_count > local.wrong + invalid {
        db.prepare_cached(&format!(
            "UPDATE {prefix}wrong_questions SET wrong_count=wrong_count-?3 WHERE {condition}"
        ))?
        .execute(params![id, uid, invalid])?;
        return Ok(());
    }
    if local.wrong == 0 {
        // 纯漏答不应再作为错题出现。若用户操作过这张卡，保留它的旧状态，
        // 特别是没有独立手动日志的游客。历史快照仅在本机保存，不参与判题或上传。
        db.prepare_cached(&format!(
            "INSERT INTO study_omission_history(uid,question_id,wrong_count,correct_streak,mastery,
                status,last_wrong_at,last_correct_at,next_review_at,reasons)
             SELECT ?2,question_id,wrong_count,correct_streak,mastery,status,last_wrong_at,last_correct_at,
                next_review_at,reasons FROM {prefix}wrong_questions WHERE {condition}
                AND (status='mastered' OR correct_streak>0 OR last_correct_at IS NOT NULL OR reasons<>''
                     OR next_review_at IS NOT datetime(last_wrong_at,'+1 day'))"
        ))?.execute(params![id, uid])?;
        db.prepare_cached(&format!(
            "DELETE FROM {prefix}wrong_questions WHERE {condition}"
        ))?
        .execute(params![id, uid])?;
        return Ok(());
    }
    let mut logged = Card::default();
    let mut linked = 0;
    if uid > 0 {
        let mut stmt = db.prepare_cached(
            "SELECT data FROM study_events WHERE account=?1 AND qid=?2
            AND omitted=0 AND kind IN ('answer','wrong') ORDER BY stamp,eid",
        )?;
        let mut rows = stmt.query(params![uid, id])?;
        while let Some(r) = rows.next()? {
            match serde_json::from_str::<Change>(&r.get::<_, String>(0)?) {
                Ok(Change::Answer { correct, date, .. }) => {
                    logged.answer(correct, date);
                    linked += 1;
                }
                Ok(Change::Wrong { mastered, date }) => logged.manual(mastered, date),
                _ => {}
            }
        }
    }
    let use_events = uid > 0 && linked == count && logged.wrong == local.wrong;
    let mut card = if use_events { logged } else { local };
    // 游客没有手动操作日志。把含漏答的旧轨迹与旧卡片比对，若有差异，说明存在
    // 额外操作（例如手动重置后又答对一题）。保留这些操作的结果和到期日。
    let keep_due = !use_events
        && (original.streak != old_streak
            || (old_streak == 0 && reset && due.is_some())
            || (status == "mastered" && card.streak < 3));
    if keep_due {
        card.streak = old_streak;
    }
    let mastery = if card.streak == 0 {
        0
    } else {
        db::review_step(card.streak).0
    };
    let status = if card.streak >= 3 {
        "mastered"
    } else {
        "active"
    };
    db.prepare_cached(&format!("UPDATE {prefix}wrong_questions SET wrong_count=?3,correct_streak=?4,
        mastery=?5,status=?6,last_wrong_at=?7,last_correct_at=CASE WHEN ?9 THEN last_correct_at ELSE ?8 END,
        next_review_at=CASE WHEN ?9 THEN next_review_at ELSE datetime(?10,?11) END WHERE {condition}"))?
        .execute(params![id,uid,card.wrong,card.streak,mastery,status,card.last_wrong,
            card.last_correct,keep_due,card.due_from,format!("+{} days",card.days)])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guest_manual_reset_and_followup_survive_in_saved_space() {
        let db = db::open(":memory:");
        db.execute_batch("
            INSERT INTO banks(id,name,created_at,updated_at) VALUES(1,'合成',datetime(),datetime());
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at)
            VALUES(1,1,'judge','合成','对','test',datetime());
            INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,answered_at) VALUES
            (1,1,'order','错',0,'2026-01-01 00:00:00'),(1,1,'exam','',0,'2026-01-02 00:00:00'),
            (1,1,'wrong','对',1,'2026-01-03 00:00:00'),(1,1,'wrong','对',1,'2026-01-04 00:00:00'),
            (1,1,'wrong','对',1,'2026-01-05 00:00:00'),(1,1,'wrong','对',1,'2026-01-08 00:00:00');
            INSERT INTO wrong_questions(question_id,bank_id,wrong_count,correct_streak,mastery,status,
                last_wrong_at,last_correct_at,next_review_at,reasons)
            VALUES(1,1,2,1,1,'active','2026-01-02 00:00:00','2026-01-08 00:00:00','2026-01-09 00:00:00','保留');
        ").unwrap();
        profiles::switch(&db, 7).unwrap();
        db.execute_batch(
            "
            INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,answered_at)
            VALUES(1,1,'exam','',0,'2026-01-06 00:00:00');
            INSERT INTO wrong_questions(question_id,bank_id,last_wrong_at,status,mastery,correct_streak)
            VALUES(1,1,'2026-01-06 00:00:00','mastered',5,3);
        ",
        )
        .unwrap();
        repair(&db).unwrap();
        repair(&db).unwrap();
        assert_eq!(db::get_q(&db, 1).unwrap().unwrap().wrong_count, 0);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM study_omission_history
            WHERE uid=7 AND question_id=1 AND status='mastered' AND mastery=5",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        profiles::switch(&db, 0).unwrap();
        profiles::remove(&db, 7).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM study_omission_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(db.query_row("SELECT wrong_count=1 AND correct_streak=1 AND mastery=1 AND status='active'
            AND last_wrong_at='2026-01-01 00:00:00' AND last_correct_at='2026-01-08 00:00:00'
            AND next_review_at='2026-01-09 00:00:00' AND reasons='保留' AND (SELECT count(*) FROM learning_answers)=5
            AND (SELECT count(*) FROM answer_records)=6 FROM wrong_questions", [], |r| r.get::<_,bool>(0)).unwrap());
    }

    #[test]
    fn unverified_blank_count_never_reclassifies_nonempty_mistakes() {
        for answer in ["甲;", "甲", "甲;乙;", "甲;;乙"] {
            assert!(!is_omission("fill", answer, false, 0));
        }
        assert!(!is_omission("fill", "甲;乙;", false, 2));
        assert!(!is_omission("fill", "甲;;乙", false, 2));
        assert!(is_omission("word_bank", "A，", false, 2));
        assert!(!is_omission("multiple", "A", false, 2));
    }
}
