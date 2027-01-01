//! SQLite 连接、表结构、公共查询与错题本状态机

use crate::models::{OptionItem, QRow, WrongState};
use rusqlite::{params, Connection, OptionalExtension};

/// 题目查询的公共 SELECT（带错题本 LEFT JOIN 与题库名）
macro_rules! questions_select {
    ($source:literal) => { concat!("SELECT q.id, q.bank_id, q.qtype, q.stem, q.options, q.answer, q.explanation, q.chapter, q.knowledge, q.difficulty, q.tags, q.source, q.fingerprint, q.import_batch_id, q.bookmarked, q.note, q.sort_index, q.created_at, COALESCE(w.wrong_count,0), w.status, COALESCE(w.correct_streak,0), COALESCE(w.mastery,0), q.bank_name, w.last_wrong_at, w.next_review_at, EXISTS(SELECT 1 FROM bank_link_items li JOIN bank_links l ON l.bank_id=li.bank_id WHERE li.qid=q.id AND l.source='plaza' AND li.position>=0), EXISTS(SELECT 1 FROM review_flags f WHERE f.qid=q.id AND f.uid=(SELECT uid FROM study_current)), EXISTS(SELECT 1 FROM study_media m WHERE m.qid=q.id AND m.uid=(SELECT uid FROM study_current) AND m.slot!='source'), w.reasons AS stored_reasons FROM ", $source, " q LEFT JOIN wrong_questions w ON w.question_id = q.id") };
}
pub const Q_SELECT: &str = questions_select!("available_questions");
pub const BANK_Q_SELECT: &str = questions_select!("bank_questions");

pub fn open(path: &str) -> Connection {
    let conn = Connection::open(path).expect("无法打开数据库文件");
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;").ok();
    conn.set_prepared_statement_cache_capacity(48);
    init_schema(&conn);
    upgrade_fingerprints(&conn).expect("更新题目去重索引失败，已回滚");
    conn
}

/// 从旧版升级时只重建判重索引。按主键分批读取，避免一次性复制整个题库。
fn upgrade_fingerprints(conn: &Connection) -> rusqlite::Result<()> {
    const VERSION: &str = "2";
    if get_setting(conn, "fingerprint_version").as_deref() == Some(VERSION) {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut read = tx.prepare(
            "SELECT id, qtype, stem, options, answer FROM questions WHERE id > ?1 ORDER BY id LIMIT 256"
        )?;
        let mut update = tx.prepare("UPDATE questions SET fingerprint = ?1 WHERE id = ?2")?;
        let mut last = i64::MIN;
        loop {
            let batch = read.query_map([last], |r| {
                let qt: String = r.get(1)?;
                let stem: String = r.get(2)?;
                let data: String = r.get(3)?;
                let answer: String = r.get(4)?;
                let options: Vec<OptionItem> = serde_json::from_str(&data).unwrap_or_default();
                Ok((r.get::<_, i64>(0)?, crate::question::fingerprint(&qt, &stem, &options, &answer)))
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            if batch.is_empty() { break; }
            for (id, fp) in batch {
                update.execute(params![fp, id])?;
                last = id;
            }
        }
    }
    set_setting(&tx, "fingerprint_version", VERSION)?;
    tx.commit()
}

pub fn init_schema(conn: &Connection) {
    conn.execute_batch(
        r#"
CREATE TABLE IF NOT EXISTS banks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'blue',
  source TEXT NOT NULL DEFAULT 'manual',
  share_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  qtype TEXT NOT NULL,
  stem TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  answer TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  chapter TEXT NOT NULL DEFAULT '',
  knowledge TEXT NOT NULL DEFAULT '',
  difficulty INTEGER NOT NULL DEFAULT 3,
  tags TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  import_batch_id INTEGER,
  bookmarked INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  sort_index INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_q_bank_order ON questions(bank_id,sort_index);
DROP INDEX IF EXISTS idx_q_bank;
CREATE INDEX IF NOT EXISTS idx_q_fp ON questions(bank_id, fingerprint);
CREATE TABLE IF NOT EXISTS import_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER,
  source_type TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'done',
  total INTEGER NOT NULL DEFAULT 0,
  success INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  warnings INTEGER NOT NULL DEFAULT 0,
  report TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS answer_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'order',
  user_answer TEXT NOT NULL DEFAULT '',
  is_correct INTEGER NOT NULL DEFAULT 0,
  time_ms INTEGER NOT NULL DEFAULT 0,
  exam_id INTEGER,
  answered_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_bank ON answer_records(bank_id);
CREATE INDEX IF NOT EXISTS idx_rec_q ON answer_records(question_id);
CREATE TABLE IF NOT EXISTS wrong_questions (
  question_id INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL,
  wrong_count INTEGER NOT NULL DEFAULT 1,
  correct_streak INTEGER NOT NULL DEFAULT 0,
  mastery INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  last_wrong_at TEXT NOT NULL,
  last_correct_at TEXT,
  next_review_at TEXT,
  reasons TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_wrong_bank ON wrong_questions(bank_id);
CREATE TABLE IF NOT EXISTS exams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER NOT NULL,
  question_ids TEXT NOT NULL DEFAULT '[]',
  answers TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ongoing',
  duration_sec INTEGER NOT NULL DEFAULT 600,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  score REAL,
  report TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS shares (
  code TEXT PRIMARY KEY,
  bank_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  import_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_banks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'blue',
  question_count INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

"#,
    )
    .expect("初始化数据库失败");
    upgrade_cloud_banks(conn).expect("迁移云题库归属失败，已回滚");
    crate::api::bank_versions::init(conn).expect("初始化题库更新信息失败");
    crate::api::profiles::init(conn).expect("学习空间初始化失败，已回滚");
}

/// 旧题库只属于原配对空间（0）。已注册账号从 1 开始，互相之间可以使用同名题库。
fn upgrade_cloud_banks(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    for (column, definition) in [
        ("account_id", "INTEGER NOT NULL DEFAULT 0"),
        ("revision", "INTEGER NOT NULL DEFAULT 1"),
        ("published_at", "TEXT"),
        ("downloads", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        let known: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('cloud_banks') WHERE name=?1)",
            [column], |r| r.get(0),
        )?;
        if !known {
            tx.execute_batch(&format!("ALTER TABLE cloud_banks ADD COLUMN {column} {definition}"))?;
        }
    }
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_cloud_banks_name;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_banks_owner ON cloud_banks(account_id,name);
         CREATE INDEX IF NOT EXISTS idx_cloud_banks_public ON cloud_banks(published_at DESC,id DESC)
           WHERE published_at IS NOT NULL;"
    )?;
    tx.commit()
}

/// 读取设置项（如 ai_config）
pub fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}

/// 写入设置项
pub fn set_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn map_q(row: &rusqlite::Row) -> rusqlite::Result<QRow> {
    let options_json: String = row.get(4)?;
    let options: Vec<OptionItem> = serde_json::from_str(&options_json).unwrap_or_default();
    Ok(QRow {
        id: row.get(0)?,
        bank_id: row.get(1)?,
        qtype: row.get(2)?,
        stem: row.get(3)?,
        options,
        answer: row.get(5)?,
        explanation: row.get(6)?,
        chapter: row.get(7)?,
        knowledge: row.get(8)?,
        difficulty: row.get(9)?,
        tags: row.get(10)?,
        source: row.get(11)?,
        fingerprint: row.get(12)?,
        import_batch_id: row.get(13)?,
        bookmarked: row.get::<_, i64>(14)? != 0,
        note: row.get(15)?,
        sort_index: row.get(16)?,
        created_at: row.get(17)?,
        wrong_count: row.get(18)?,
        wrong_status: row.get(19)?,
        correct_streak: row.get(20)?,
        mastery: row.get(21)?,
        bank_name: row.get(22)?,
        last_wrong_at: row.get(23)?,
        next_review_at: row.get(24)?,
        can_report: row.get(25)?,
        flagged: row.get(26)?,
        images: row.get(27)?,
    })
}

pub fn get_q(conn: &Connection, id: i64) -> rusqlite::Result<Option<QRow>> {
    let sql = format!("{} WHERE q.id = ?1", Q_SELECT);
    conn.prepare_cached(&sql)?.query_row([id], map_q).optional()
}

/// 返回本次连对后的掌握度与复习间隔，历史恢复和正常判分共用。
pub(crate) fn review_step(streak: i64) -> (i64, i64) {
    match streak {
        1 => (1, 1),
        2 => (2, 3),
        _ => (5, 30),
    }
}

/// 跨设备重放使用原始作答时间，避免同步当天重新计算复习间隔。
pub fn apply_wrong_at(conn:&Connection,q:&QRow,is_correct:bool,date:&str)->rusqlite::Result<WrongState>{
    if !is_correct {
        let wc:i64=conn.prepare_cached(
            "INSERT INTO wrong_questions (question_id, bank_id, wrong_count, correct_streak, mastery, status, last_wrong_at, next_review_at)
             VALUES (?1, ?2, 1, 0, 0, 'active', ?3,
               CASE WHEN EXISTS(SELECT 1 FROM spaced_periods WHERE uid=(SELECT uid FROM study_current) AND since<=?3 AND ?3<until)
                 THEN datetime(?3,'start of day','+1 day') ELSE datetime(?3,'+1 day') END)
             ON CONFLICT(question_id) DO UPDATE SET
               wrong_count = wrong_count + 1, correct_streak = 0, mastery = 0, status = 'active',
               last_wrong_at = ?3, next_review_at = excluded.next_review_at RETURNING wrong_count"
        )?.query_row(params![q.id, q.bank_id, date], |r| r.get(0))?;
        return Ok(WrongState {
            wrong_count: wc,
            correct_streak: 0,
            mastery: 0,
            status: Some("active"),
            mastered_now: false,
        });
    }

    let cur = conn.prepare_cached(
        "SELECT correct_streak,status,wrong_count,mastery,
           EXISTS(SELECT 1 FROM spaced_periods WHERE uid=(SELECT uid FROM study_current) AND since<=?2 AND ?2<until),
           date(?2)<date(next_review_at) OR date(?2)<=date(COALESCE(last_correct_at,'0001-01-01'))
         FROM wrong_questions WHERE question_id=?1"
    )?.query_row(params![q.id,date],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,
        r.get(2)?,r.get(3)?,r.get::<_,bool>(4)?,r.get::<_,Option<bool>>(5)?))).optional()?;
    if let Some((streak,status,wrong_count,mastery,spaced,early)) = cur {
        if status == "mastered" || (spaced && early.unwrap_or(false)) {
            return Ok(WrongState { wrong_count, correct_streak:streak, mastery,
                status:Some(if status=="mastered" {"mastered"} else {"active"}), mastered_now:false });
        }
        let ns = streak + 1;
        let (mastery,mut days) = review_step(ns);
        // 首次错后次日复测。按时答对，后两次分别落在第 3 天、第 7 天。
        if spaced && ns < 3 { days = ns * 2; }
        let mastered_now = ns >= 3;
        let status = if mastered_now { "mastered" } else { "active" };
        conn.prepare_cached("UPDATE wrong_questions SET correct_streak=?1,mastery=?2,status=?3,
             last_correct_at=?6,next_review_at=datetime(?6,?4,?7) WHERE question_id=?5")?
            .execute(params![ns,mastery,status,format!("+{days} days"),q.id,date,if spaced {"start of day"} else {"+0 days"}])?;
        return Ok(WrongState { wrong_count,correct_streak:ns,mastery,status:Some(status),mastered_now });
    }

    Ok(WrongState::default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rebuilding_old_index_preserves_user_data_and_does_not_repeat() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn);
        conn.execute_batch("
            INSERT INTO banks(id, name, created_at, updated_at) VALUES (1,'旧题库','y','y');
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 530)
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,note,bookmarked,created_at)
                SELECT i,1,'fill','题'||i,'-3;0.5','old','笔记',1,'y' FROM n;
            INSERT INTO answer_records(question_id,bank_id,user_answer,is_correct,answered_at)
                VALUES(530,1,'-3;0.5',1,'y');
        ").unwrap();
        upgrade_fingerprints(&conn).unwrap();
        let count: i64 = conn.query_row(
            "SELECT count(*) FROM questions WHERE fingerprint != 'old' AND note='笔记' AND bookmarked=1",[],|r|r.get(0)
        ).unwrap();
        assert_eq!(count, 530);
        let fp: String = conn.query_row("SELECT fingerprint FROM questions JOIN answer_records ON questions.id=answer_records.question_id", [], |r|r.get(0)).unwrap();
        assert_eq!(fp, crate::question::fingerprint("fill", "题530", &[], "-3;0.5"));
        let end = conn.total_changes();
        upgrade_fingerprints(&conn).unwrap();
        assert_eq!(end, conn.total_changes());
    }
}
