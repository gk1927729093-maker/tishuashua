//! 题库内容可以在本机留存，学习数据分账号保存。旧版记录归未登录空间，合并前不上传。
use super::{cloud, ApiError};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

const TABLES:[(&str,&str);3]=[
    ("answer_records","id,question_id,bank_id,mode,user_answer,is_correct,time_ms,exam_id,answered_at,omitted"),
    ("wrong_questions","question_id,bank_id,wrong_count,correct_streak,mastery,status,last_wrong_at,last_correct_at,next_review_at,reasons"),
    ("exams","id,bank_id,question_ids,answers,status,duration_sec,started_at,submitted_at,score,report")
];

pub(crate) fn init(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    // 常规接口通过视图读取，退出登录立即生效。切换账号、迁移和维护同步引用仍操作完整底表。
    // 旧版 cloud 副本没有可核实的来源，只限制明确从广场下载的新版副本。
    tx.execute_batch("
        CREATE TABLE IF NOT EXISTS study_current(singleton INTEGER PRIMARY KEY CHECK(singleton=1),uid INTEGER NOT NULL);
        INSERT OR IGNORE INTO study_current VALUES(1,0);
        CREATE TABLE IF NOT EXISTS study_state(uid INTEGER PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0,
            last_sync INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 1, last_event INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS study_saved_marks(uid INTEGER NOT NULL,qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            bookmarked INTEGER NOT NULL,note TEXT NOT NULL,PRIMARY KEY(uid,qid));
        CREATE INDEX IF NOT EXISTS saved_mark_question ON study_saved_marks(qid);
        CREATE TABLE IF NOT EXISTS study_events(
            seq INTEGER PRIMARY KEY AUTOINCREMENT,account INTEGER NOT NULL,eid TEXT NOT NULL, stamp INTEGER NOT NULL,
            ref TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,pending INTEGER NOT NULL DEFAULT 0,
            qid INTEGER REFERENCES questions(id) ON DELETE SET NULL, UNIQUE(account,eid));
        CREATE INDEX IF NOT EXISTS study_event_queue ON study_events(account,pending,seq);
        CREATE INDEX IF NOT EXISTS study_event_ref ON study_events(account,ref,kind,stamp,eid);
        CREATE INDEX IF NOT EXISTS study_event_question ON study_events(qid,account,stamp,eid);
        CREATE TABLE IF NOT EXISTS study_refs(qid INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
            bank INTEGER NOT NULL,scope TEXT NOT NULL,ref TEXT UNIQUE NOT NULL,slot INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS study_ref_slot ON study_refs(scope,slot);
        CREATE INDEX IF NOT EXISTS study_ref_bank ON study_refs(bank,slot);
        CREATE TABLE IF NOT EXISTS study_dirty(bank INTEGER PRIMARY KEY);
        CREATE TRIGGER IF NOT EXISTS study_changed AFTER UPDATE OF fingerprint,bank_id ON questions
        WHEN NEW.fingerprint!=OLD.fingerprint OR NEW.bank_id!=OLD.bank_id BEGIN
            INSERT OR IGNORE INTO study_dirty VALUES(OLD.bank_id);
            INSERT OR IGNORE INTO study_dirty VALUES(NEW.bank_id);
        END;
        CREATE TRIGGER IF NOT EXISTS study_inserted AFTER INSERT ON questions BEGIN
            INSERT OR IGNORE INTO study_dirty VALUES(NEW.bank_id);
        END;
        CREATE TRIGGER IF NOT EXISTS study_deleted AFTER DELETE ON questions BEGIN
            INSERT OR IGNORE INTO study_dirty VALUES(OLD.bank_id);
        END;
        INSERT OR IGNORE INTO study_dirty SELECT id FROM banks b WHERE NOT EXISTS(SELECT 1 FROM study_refs r WHERE r.bank=b.id);
    ")?;
    // 首次升级后补拉旧版设备跳过的背题位置。原事件 ID 可确保重放不重复计分。
    if !tx.table_exists(None, "study_protocol_v2")? {
        tx.execute_batch("CREATE TABLE study_protocol_v2(version INTEGER PRIMARY KEY); UPDATE study_state SET cursor=0;")?;
    }
    // 先升级活动表，再用相同列创建或升级未登录空间和其他账号的存档。
    let upgrade = super::learning::omissions::prepare(&tx)?;
    for (table, columns) in TABLES {
        let fk = if table == "exams" {
            "bank_id"
        } else {
            "question_id"
        };
        let (base, key) = if table == "exams" {
            ("banks", "bank_id")
        } else {
            ("questions", "question_id")
        };
        tx.execute_batch(&format!("CREATE TABLE IF NOT EXISTS study_saved_{table} AS SELECT 0 AS uid,{columns} FROM {table} WHERE 0;
            CREATE INDEX IF NOT EXISTS saved_{table}_user ON study_saved_{table}(uid);
            CREATE INDEX IF NOT EXISTS saved_{table}_ref ON study_saved_{table}({fk});
            CREATE TRIGGER IF NOT EXISTS saved_{table}_deleted AFTER DELETE ON {base} BEGIN
                DELETE FROM study_saved_{table} WHERE {key}=OLD.id;
            END;"))?;
    }
    super::learning::omissions::finish(&tx, upgrade)?;
    super::review::init(&tx)?;
    super::night::init(&tx)?;
    super::cards::init(&tx)?;
    super::media::init(&tx)?;
    super::recovery::init(&tx)?;
    super::portable::init(&tx)?;
    tx.commit()
}

pub(super) fn current(db: &Connection) -> rusqlite::Result<i64> {
    db.prepare_cached("SELECT uid FROM study_current WHERE singleton=1")?.query_row([], |r| {
        r.get(0)
    })
}
pub(super) fn checked(db: &Connection, cfg: &cloud::CloudConfig) -> Result<i64, ApiError> {
    let uid = current(db)?;
    if uid <= 0 || Some(uid) != cfg.account_id || cloud::load_cloud_config(db).token != cfg.token {
        return Err(ApiError::conflict("账号已切换，请刷新后重试。"));
    }
    Ok(uid)
}
/// 调用方在同一事务里写入登录凭据。未提交的考试和卷面报告只留在原来的设备。
pub(super) fn switch(db: &Connection, uid: i64) -> rusqlite::Result<()> {
    let old = current(db)?;
    if uid == old {
        return Ok(());
    }
    db.execute("INSERT INTO study_saved_marks SELECT ?1,id,bookmarked,note FROM questions WHERE bookmarked<>0 OR note<>''",[old])?;
    db.execute(
        "UPDATE questions SET bookmarked=0,note='' WHERE bookmarked<>0 OR note<>''",
        [],
    )?;
    db.execute(
        "UPDATE questions AS q SET bookmarked=m.bookmarked,note=m.note FROM study_saved_marks AS m
        WHERE q.id=m.qid AND m.uid=?1",
        [uid],
    )?;
    db.execute("DELETE FROM study_saved_marks WHERE uid=?1", [uid])?;
    for (table, columns) in TABLES {
        db.execute(
            &format!(
                "INSERT INTO study_saved_{table}(uid,{columns}) SELECT ?1,{columns} FROM {table}"
            ),
            [old],
        )?;
        db.execute(&format!("DELETE FROM {table}"), [])?;
        restore(db, table, columns, uid)?;
    }
    db.execute("UPDATE study_current SET uid=?1 WHERE singleton=1", [uid])?;
    if uid > 0 {
        db.execute("INSERT OR IGNORE INTO study_state(uid) VALUES(?1)", [uid])?;
    }
    Ok(())
}
fn restore(db: &Connection, table: &str, columns: &str, uid: i64) -> rusqlite::Result<()> {
    db.execute(
        &format!(
            "INSERT INTO {table}({columns}) SELECT {columns} FROM study_saved_{table} WHERE uid=?1"
        ),
        [uid],
    )?;
    db.execute(
        &format!("DELETE FROM study_saved_{table} WHERE uid=?1"),
        [uid],
    )?;
    Ok(())
}
pub(super) fn remove(db: &Connection, uid: i64) -> rusqlite::Result<()> {
    if uid <= 0 {
        return Ok(());
    }
    for (table, _) in TABLES {
        db.execute(
            &format!("DELETE FROM study_saved_{table} WHERE uid=?1"),
            [uid],
        )?;
    }
    for table in ["study_media","study_cards","night_review","question_trash","answer_context","review_schedule","review_periods","review_flags","study_saved_marks","local_trash","import_previous"] {
        db.execute(&format!("DELETE FROM {table} WHERE uid=?1"),[uid])?;
    }
    db.execute("DELETE FROM bank_auto WHERE uid=?1", [uid])?;
    db.execute("DELETE FROM study_omission_history WHERE uid=?1", [uid])?;
    db.execute("DELETE FROM bank_links WHERE uid=?1 AND source='cloud'", [uid])?;
    db.execute("DELETE FROM study_state WHERE uid=?1", [uid])?;
    db.execute("DELETE FROM study_events WHERE account=?1", [uid])?;
    Ok(())
}
pub(super) fn restore_guest_records(db: &Connection) -> rusqlite::Result<()> {
    let uid = current(db)?;
    db.execute("UPDATE study_omission_history SET uid=?1 WHERE uid=0", [uid])?;
    db.execute("UPDATE answer_context SET uid=?1 WHERE uid=0", [uid])?;
    for (table, columns) in TABLES {
        if table != "wrong_questions" {
            restore(db, table, columns, 0)?;
        }
    }
    Ok(())
}

// 本机主键、题库名和导入顺序在另一台设备上可能不同。按排序后的题目集合计算编号，
// 同内容的额外副本单独编号，避免一次答题在多份本地副本中重复统计。
pub(super) fn prepare(db: &Connection) -> rusqlite::Result<()> {
    let mut dirty = db.prepare_cached("SELECT bank FROM study_dirty ORDER BY bank")?;
    let banks = dirty
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for bank in banks {
        if super::bank_versions::prepare_refs(db,bank)? {
            db.execute("DELETE FROM study_dirty WHERE bank=?1",[bank])?;
            continue;
        }
        let mut stmt = db.prepare_cached(
            "SELECT id,fingerprint FROM questions WHERE bank_id=?1 ORDER BY fingerprint,id",
        )?;
        let entries = stmt
            .query_map([bank], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        db.execute("DELETE FROM study_refs WHERE bank=?1", [bank])?;
        if !entries.is_empty() {
            let mut sha = Sha256::new();
            sha.update(b"study-bank-v1:");
            for (_, fp) in &entries {
                sha.update(fp.as_bytes());
                sha.update([0]);
            }
            let base = format!("{:x}", sha.finalize());
            let mut scope = base.clone();
            let mut n = 0;
            while db.query_row(
                "SELECT EXISTS(SELECT 1 FROM study_refs WHERE scope=?1)",
                [&scope],
                |r| r.get::<_, bool>(0),
            )? {
                n += 1;
                scope = format!("{:x}", Sha256::digest(format!("{base}/{n}")));
            }
            let mut insert = db.prepare_cached(
                "INSERT INTO study_refs(qid,bank,scope,ref,slot) VALUES (?1,?2,?3,?4,?5)",
            )?;
            for (slot, (id, fp)) in entries.into_iter().enumerate() {
                let key = format!("{:x}", Sha256::digest(format!("{scope}/{slot}/{fp}")));
                insert.execute(params![id, bank, scope, key, slot as i64])?;
            }
        }
        db.execute("DELETE FROM study_dirty WHERE bank=?1", [bank])?;
    }
    Ok(())
}
