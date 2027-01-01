use super::*;
use crate::{
    api::{cloud, profiles},
    db,
};

fn changed() -> ApiError {
    ApiError::conflict("账号已切换，请刷新后再试。")
}

pub(super) fn append(
    db: &Connection,
    uid: i64,
    qid: Option<i64>,
    key: String,
    data: Change,
    at: Option<i64>,
) -> Result<(), ApiError> {
    let stamp = if let Some(at) = at {
        at
    } else {
        db.query_row("UPDATE study_state SET last_event=max(last_event+1,?1) WHERE uid=?2 RETURNING last_event",
            params![now(),uid],|r|r.get(0))?
    };
    let event = Event::fresh(key, stamp, data);
    event.validate()?;
    put(db, uid, &event, qid, true)?;
    Ok(())
}

// 本机和服务器执行相同的字段级合并。消息重试及同设备消息回传不会重复计数。
fn put(
    db: &Connection,
    uid: i64,
    event: &Event,
    qid: Option<i64>,
    local: bool,
) -> Result<bool, ApiError> {
    let kind = event.data.name();
    let data = serde_json::to_string(&event.data)?;
    if data.len() > UNIT {
        return Err(ApiError::bad("这组练习进度过大，请拆分练习。"));
    }
    if event.data.compact() {
        let latest: Option<(i64, String)> = db
            .query_row(
                "SELECT stamp,eid FROM study_events WHERE account=?1 AND ref=?2 AND kind=?3",
                params![uid, event.key, kind],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((at, eid)) = latest {
            if (at, &eid) >= (event.at, &event.id) {
                return Ok(false);
            }
            db.execute(
                "DELETE FROM study_events WHERE account=?1 AND eid=?2",
                params![uid, eid],
            )?;
        }
    }
    let omitted = matches!(&event.data,Change::Answer{mode,answer,..} if mode=="exam" && answer.trim().is_empty());
    let n = db.execute(
        "INSERT INTO study_events(account,eid,stamp,ref,kind,data,pending,qid,omitted)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(account,eid) DO NOTHING",
        params![
            uid,
            event.id,
            event.at,
            event.key,
            kind,
            data,
            local && !omitted,
            qid,
            omitted
        ],
    )?;
    if n != 0 && !local {
        db.execute(
            "UPDATE study_state SET last_event=max(last_event,?1) WHERE uid=?2",
            params![event.at, uid],
        )?;
    }
    Ok(n != 0)
}
fn reference(db: &Connection, qid: i64) -> rusqlite::Result<String> {
    db.prepare_cached("SELECT ref FROM study_refs WHERE qid=?1")?
        .query_row([qid], |r| r.get(0))
}

fn record_answer(db: &Connection, uid: i64, id: i64, at: Option<i64>) -> Result<(), ApiError> {
    let (qid,data):(i64,Change)=db.prepare_cached(
       "SELECT question_id,mode,user_answer,is_correct,max(0,time_ms),answered_at FROM answer_records WHERE id=?1")?
        .query_row([id],|r|Ok((r.get(0)?,Change::Answer{mode:r.get(1)?,answer:r.get(2)?,correct:r.get(3)?,ms:r.get(4)?,date:r.get(5)?})))?;
    append(db, uid, Some(qid), reference(db, qid)?, data, at)
}
pub(in crate::api) fn answer(db: &Connection, id: i64) -> Result<(), ApiError> {
    let uid = profiles::current(db)?;
    if uid <= 0 {
        return Ok(());
    }
    profiles::prepare(db)?;
    record_answer(db, uid, id, None)
}
pub(in crate::api) fn wrong(db: &Connection, qid: i64, mastered: bool) -> Result<(), ApiError> {
    let uid = profiles::current(db)?;
    if uid <= 0 {
        return Ok(());
    }
    profiles::prepare(db)?;
    let date = db.query_row("SELECT datetime('now','localtime')", [], |r| r.get(0))?;
    append(
        db,
        uid,
        Some(qid),
        reference(db, qid)?,
        Change::Wrong { mastered, date },
        None,
    )
}
pub(in crate::api) fn marks(
    db: &Connection,
    qid: i64,
    star: Option<bool>,
    note: Option<String>,
) -> Result<(), ApiError> {
    let uid = profiles::current(db)?;
    if uid <= 0 || (star.is_none() && note.is_none()) {
        return Ok(());
    }
    profiles::prepare(db)?;
    let key = reference(db, qid)?;
    if let Some(value) = star {
        append(
            db,
            uid,
            Some(qid),
            key.clone(),
            Change::Star { value },
            None,
        )?;
    }
    if let Some(text) = note {
        append(db, uid, Some(qid), key, Change::Note { text }, None)?;
    }
    Ok(())
}

/// 离线设备可能较晚上传更早的答案。只按时间重放有变化的题，使用与本机判题相同的间隔规则。
fn replay(
    db: &Connection,
    uid: i64,
    qid: i64,
    incoming: impl Fn(i64) -> bool,
) -> Result<(), ApiError> {
    let q = crate::api::recovery::stored_question(db, qid)?.ok_or_else(malformed)?;
    // 一些旧库只保留了本机记录或错题次数。缺少事件时从现有卡片继续，
    // 避免迟到的一次答对或手动操作把仍有效的旧错题覆盖掉。
    let incomplete = q.wrong_count > 0
        && db
            .prepare_cached(
                "SELECT count(*) > (SELECT count(*) FROM study_events
           WHERE account=?1 AND qid=?2 AND kind='answer' AND omitted=0)
           OR count(*) FILTER(WHERE is_correct=0) < ?3
           FROM learning_answers WHERE question_id=?2",
            )?
            .query_row(params![uid, qid, q.wrong_count], |r| r.get::<_, bool>(0))?;
    let reasons: Option<String> = db
        .prepare_cached("SELECT reasons FROM wrong_questions WHERE question_id=?1 AND reasons<>''")?
        .query_row([qid], |r| r.get(0))
        .optional()?;
    if !incomplete {
        db.execute("DELETE FROM wrong_questions WHERE question_id=?1", [qid])?;
    }
    let mut stmt = db.prepare_cached(
        "SELECT data,seq FROM study_events
        WHERE account=?1 AND qid=?2 AND omitted=0 AND kind IN ('answer','wrong') ORDER BY stamp,eid",
    )?;
    let mut rows = stmt.query(params![uid, qid])?;
    while let Some(row) = rows.next()? {
        if incomplete && !incoming(row.get(1)?) {
            continue;
        }
        match serde_json::from_str::<Change>(&row.get::<_, String>(0)?)? {
            Change::Answer { correct, date, .. } => {
                db::apply_wrong_at(db, &q, correct, &date)?;
            }
            Change::Wrong { mastered: true, .. } => {
                db.execute("UPDATE wrong_questions SET status='mastered',mastery=5,correct_streak=3 WHERE question_id=?1",[qid])?;
            }
            Change::Wrong {
                mastered: false,
                date,
            } => {
                db.execute("UPDATE wrong_questions SET status='active',mastery=0,correct_streak=0,next_review_at=?1 WHERE question_id=?2",params![date,qid])?;
            }
            _ => {}
        }
    }
    if let Some(reasons) = reasons {
        db.execute(
            "UPDATE wrong_questions SET reasons=?1 WHERE question_id=?2",
            params![reasons, qid],
        )?;
    }
    Ok(())
}

// 尚未下载题库时记录仍留在本机队列里。获得完整题库后再绑定，绝不按裸题号猜测。
pub(super) fn reconcile(db: &Connection, uid: i64) -> Result<usize, ApiError> {
    profiles::prepare(db)?;
    let mut rebuild = HashSet::new();
    let mut incoming = HashSet::new();
    let mut applied = 0;
    loop {
        let mut stmt=db.prepare_cached("SELECT e.seq,r.qid,r.bank,e.data,q.qtype,
            CASE WHEN EXISTS(SELECT 1 FROM bank_links b WHERE b.bank_id=q.bank_id)
                 THEN 0 ELSE 1+length(q.answer)-length(replace(q.answer,';','')) END
            FROM study_events e JOIN study_refs r ON r.ref=e.ref
            JOIN bank_questions q ON q.id=r.qid
            WHERE e.account=?1 AND e.qid IS NULL AND e.omitted=0 AND e.kind<>'resume' ORDER BY e.stamp,e.eid LIMIT 256")?;
        let rows = stmt
            .query_map([uid], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, u32>(5)? as usize,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if rows.is_empty() {
            break;
        }
        for (seq, qid, bank, data, qtype, blanks) in rows {
            match serde_json::from_str(&data)? {
                Change::Answer {
                    mode,
                    answer,
                    correct,
                    ms,
                    date,
                } => {
                    // 旧设备可能在新版本修复后才上传漏答。保留事件用于去重，不再生成有效作答。
                    if mode == "exam" && omissions::is_omission(&qtype, &answer, correct, blanks) {
                        db.execute(
                            "UPDATE study_events SET qid=?1,omitted=1,pending=0 WHERE seq=?2",
                            params![qid, seq],
                        )?;
                        continue;
                    }
                    db.execute("INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,time_ms,answered_at)
                       VALUES(?1,?2,?3,?4,?5,?6,?7)",params![qid,bank,mode,answer,correct,ms,date])?;
                    rebuild.insert(qid);
                    incoming.insert(seq);
                }
                Change::Wrong { .. } => {
                    rebuild.insert(qid);
                    incoming.insert(seq);
                }
                Change::Star { value } => {
                    db.execute(
                        "UPDATE questions SET bookmarked=?1 WHERE id=?2",
                        params![value, qid],
                    )?;
                }
                Change::Note { text } => {
                    db.execute(
                        "UPDATE questions SET note=?1 WHERE id=?2",
                        params![text, qid],
                    )?;
                }
                Change::Resume { .. } => {}
            }
            db.execute(
                "UPDATE study_events SET qid=?1 WHERE seq=?2",
                params![qid, seq],
            )?;
            applied += 1;
        }
    }
    for id in rebuild {
        replay(db, uid, id, |seq| incoming.contains(&seq))?;
    }
    Ok(applied)
}

fn counts(db: &Connection, uid: i64) -> rusqlite::Result<Value> {
    let (last, auto): (i64, bool) = db.query_row(
        "SELECT last_sync,auto FROM study_state WHERE uid=?1",
        [uid],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let pending: i64 = db.query_row(
        "SELECT count(*) FROM study_events WHERE account=?1 AND pending=1 AND omitted=0",
        [uid],
        |r| r.get(0),
    )?;
    let waiting: i64 = db.query_row(
        "SELECT count(*) FROM study_events WHERE account=?1 AND qid IS NULL AND omitted=0 AND kind<>'resume'",
        [uid],
        |r| r.get(0),
    )?;
    let guest:i64=db.query_row("SELECT (SELECT count(*) FROM study_saved_answer_records WHERE uid=0)+
        (SELECT count(*) FROM study_saved_marks WHERE uid=0)+(SELECT count(*) FROM study_saved_exams WHERE uid=0)",[],|r|r.get(0))?;
    Ok(
        json!({"account_id":uid,"last_sync":last,"automatic":auto,"pending":pending,"unmatched":waiting,"guest":guest}),
    )
}
pub(in crate::api) async fn status(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    let tx = db.unchecked_transaction()?;
    let applied = reconcile(&tx, uid)?;
    let mut data = counts(&tx, uid)?;
    data["applied"] = json!(applied);
    tx.commit()?;
    Ok(Json(data))
}
#[derive(Deserialize)]
pub(in crate::api) struct Options {
    automatic: bool,
}
pub(in crate::api) async fn preferences(
    State(st): State<AppState>,
    Json(input): Json<Options>,
) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    db.execute(
        "UPDATE study_state SET auto=?1 WHERE uid=?2",
        params![input.automatic, uid],
    )?;
    Ok(Json(counts(&db, uid)?))
}

#[derive(Deserialize)]
pub(in crate::api) struct Merge {
    account_id: i64,
    confirm: String,
}

// 合并游客记录时没有手动操作日志。保留最后三次答对的时间，若当前连对更短，
// 在实际连对开始前补回手动重置的顺序，避免合并后把该题再次标为已掌握。
#[derive(Default)]
struct GuestProgress {
    last: i64,
    recent: [i64; 3],
}

impl GuestProgress {
    fn add(&mut self, stamp: i64, correct: bool) {
        self.last = stamp;
        if correct {
            self.recent.rotate_right(1);
            self.recent[0] = stamp;
        } else {
            self.recent = [0; 3];
        }
    }

    fn manual_at(&self, mastered: bool, streak: i64) -> Option<i64> {
        if mastered || (streak == 0 && self.recent[0] != 0) {
            Some(self.last + 1)
        } else if (1..=2).contains(&streak) && self.recent[streak as usize] != 0 {
            Some(self.recent[streak as usize - 1] - 1)
        } else {
            None
        }
    }
}

/// 旧版未区分登录身份。必须由本人明确选择合并，成功后从访客空间移走，不能再被下一账号导入。
pub(in crate::api) async fn claim(
    State(st): State<AppState>,
    Json(input): Json<Merge>,
) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    if input.account_id != uid || input.confirm != "合并" {
        return Err(changed());
    }
    let tx = db.unchecked_transaction()?;
    reconcile(&tx, uid)?;
    let records = {
        let mut read=tx.prepare("SELECT id,question_id,unixepoch(answered_at,'utc')*1000,is_correct FROM study_saved_answer_records
            WHERE uid=0 AND omitted=0 ORDER BY answered_at,id")?;
        let result = read
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        result
    };
    profiles::restore_guest_records(&tx)?;
    let previous: i64 = tx.query_row("SELECT IFNULL(max(seq),0) FROM study_events", [], |r| {
        r.get(0)
    })?;
    let mut last = 0;
    let mut touched = std::collections::HashMap::<i64, GuestProgress>::new();
    for (rid, qid, date, correct) in records {
        last = date.max(last + 2);
        record_answer(&tx, uid, rid, Some(last))?;
        touched.entry(qid).or_default().add(last, correct);
    }
    for (qid, progress) in touched {
        let manual:Option<(String,i64,String)>=tx.query_row(
          "SELECT status,correct_streak,COALESCE(next_review_at,last_wrong_at) FROM study_saved_wrong_questions WHERE uid=0 AND question_id=?1",
          [qid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((status, streak, date)) = manual {
            let mastered = status == "mastered";
            if let Some(stamp) = progress.manual_at(mastered, streak) {
                append(
                    &tx,
                    uid,
                    Some(qid),
                    reference(&tx, qid)?,
                    Change::Wrong { mastered, date },
                    Some(stamp),
                )?;
            }
        }
        replay(&tx, uid, qid, |seq| seq > previous)?;
    }
    tx.execute(
        "UPDATE study_state SET last_event=max(last_event,?1) WHERE uid=?2",
        params![last + 1, uid],
    )?;
    tx.execute("DELETE FROM study_saved_wrong_questions WHERE uid=0", [])?;
    {
        let mut read=tx.prepare("SELECT q.id,q.bookmarked,q.note,m.bookmarked,m.note FROM study_saved_marks m JOIN questions q ON q.id=m.qid WHERE m.uid=0")?;
        let mut rows = read.query([])?;
        while let Some(r) = rows.next()? {
            let qid: i64 = r.get(0)?;
            let old: String = r.get(2)?;
            let guest: String = r.get(4)?;
            let star = r.get::<_, bool>(3)? && !r.get::<_, bool>(1)?;
            if star {
                tx.execute("UPDATE questions SET bookmarked=1 WHERE id=?1", [qid])?;
            }
            let note = if !guest.is_empty() && old != guest {
                let combined = if !old.is_empty() {
                    format!("{old}\n\n{guest}")
                } else {
                    guest
                };
                if combined.chars().count() > 2000 {
                    return Err(ApiError::conflict(
                        "合并后有一条笔记超过 2000 字，已完整保留两份记录，请先精简笔记。",
                    ));
                }
                tx.execute(
                    "UPDATE questions SET note=?1 WHERE id=?2",
                    params![combined, qid],
                )?;
                Some(combined)
            } else {
                None
            };
            marks(&tx, qid, star.then_some(true), note)?;
        }
    }
    tx.execute("DELETE FROM study_saved_marks WHERE uid=0", [])?;
    let data = counts(&tx, uid)?;
    tx.commit()?;
    Ok(Json(data))
}

fn page(db: &Connection, uid: i64) -> Result<(i64, Vec<Event>), ApiError> {
    let cursor = db.query_row("SELECT cursor FROM study_state WHERE uid=?1", [uid], |r| {
        r.get(0)
    })?;
    let mut stmt=db.prepare("SELECT eid,stamp,ref,data FROM study_events WHERE account=?1 AND pending=1 AND omitted=0 ORDER BY seq LIMIT ?2")?;
    let mut rows = stmt.query(params![uid, PAGE as i64])?;
    let mut size = 0;
    let mut events = Vec::new();
    while let Some(row) = rows.next()? {
        let data: String = row.get(3)?;
        size += data.len() + 192;
        if size > BUDGET {
            break;
        }
        events.push(Event {
            id: row.get(0)?,
            at: row.get(1)?,
            key: row.get(2)?,
            data: serde_json::from_str(&data)?,
        });
    }
    Ok((cursor, events))
}

#[derive(Deserialize)]
struct Response {
    account_id: i64,
    events: Vec<Event>,
    after: i64,
    more: bool,
}
#[derive(Deserialize)]
pub(in crate::api) struct SyncOptions {
    #[serde(default)]
    automatic: bool,
}

/// 取快照后即释放 SQLite 锁。新产生的修改不在本次回执里。提交前重验账号和游标。
pub(in crate::api) async fn sync(
    State(st): State<AppState>,
    Json(options): Json<SyncOptions>,
) -> Result<Json<Value>, ApiError> {
    static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SYNC
        .try_lock()
        .map_err(|_| ApiError::conflict("正在同步学习记录，请稍候。"))?;
    let cfg = cloud::active_account(&st)?;
    let (cursor, sent) = {
        let db = st.db.lock().unwrap();
        let uid = profiles::checked(&db, &cfg)?;
        if options.automatic
            && !db.query_row("SELECT auto FROM study_state WHERE uid=?1", [uid], |r| {
                r.get::<_, bool>(0)
            })?
        {
            return Ok(Json(counts(&db, uid)?));
        }
        page(&db, uid)?
    };
    let body = json!({"after":cursor,"events":sent,"memorize":true});
    let (s, v) = cloud::session_json(
        &st,
        reqwest::Method::POST,
        &cfg,
        "/api/cloud/study",
        Some(&body),
    )
    .await
    .map_err(|_| ApiError::bad("暂时连不上服务器，记录已保存在本机。"))?;
    if s != 200 {
        return Err(cloud::remote_err(s, &v));
    }
    let result: Response = serde_json::from_value(v).map_err(|_| malformed())?;
    if result.after < cursor
        || result.events.len() > PAGE
        || (result.more && result.after == cursor)
    {
        return Err(malformed());
    }
    let db = st.db.lock().unwrap();
    let uid = profiles::checked(&db, &cfg)?;
    if result.account_id != uid {
        return Err(changed());
    }
    let tx = db.unchecked_transaction()?;
    for event in &sent {
        tx.execute(
            "UPDATE study_events SET pending=0 WHERE account=?1 AND eid=?2",
            params![uid, event.id],
        )?;
    }
    let mut received = 0;
    let mut positions = false;
    for e in &result.events {
        e.validate()?;
        if put(&tx, uid, e, None, false)? {
            positions |= matches!(&e.data, Change::Resume { .. });
            received += 1;
        }
    }
    let applied = reconcile(&tx, uid)?;
    let more = result.more
        || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM study_events WHERE account=?1 AND pending=1 AND omitted=0)",
            [uid],
            |r| r.get::<_, bool>(0),
        )?;
    if tx.execute(
        "UPDATE study_state SET cursor=?1,last_sync=CASE WHEN ?2 THEN last_sync ELSE ?3 END
        WHERE uid=?4 AND cursor=?5",
        params![result.after, more, now(), uid, cursor],
    )? != 1
    {
        return Err(changed());
    }
    let mut data = counts(&tx, uid)?;
    tx.commit()?;
    data["sent"] = json!(sent.len());
    data["received"] = json!(received);
    data["applied"] = json!(applied);
    data["positions"] = json!(positions);
    data["more"] = json!(more);
    Ok(Json(data))
}

#[cfg(test)]
mod omission_tests {
    use super::*;

    fn sample_bank() -> Connection {
        let db = db::open(":memory:");
        profiles::switch(&db, 7).unwrap();
        db.execute_batch(
            "
            INSERT INTO banks(id,name,created_at,updated_at) VALUES(1,'合成',datetime(),datetime());
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at)
            VALUES(1,1,'fill','合成','甲;乙','test',datetime());
        ",
        )
        .unwrap();
        profiles::prepare(&db).unwrap();
        db
    }

    #[test]
    fn spaced_practice_replays_late_answers_once_per_day() {
        let db=sample_bank();
        db.execute("INSERT INTO review_schedule VALUES(7,'2026-01-01 00:00:00')",[]).unwrap();
        let key=reference(&db,1).unwrap();
        let send=|day:i64,hour:i64,correct:bool|{
            let event=Event::fresh(key.clone(),day*100+hour,Change::Answer{
                mode:"order".into(),answer:if correct{"甲;乙"}else{"甲;丙"}.into(),
                correct,ms:1000,date:format!("2026-01-{day:02} {hour:02}:00:00"),
            });
            event.validate().unwrap();
            assert!(put(&db,7,&event,None,false).unwrap());
            assert!(!put(&db,7,&event,None,false).unwrap());
            reconcile(&db,7).unwrap();
            db::get_q(&db,1).unwrap().unwrap()
        };
        assert_eq!(send(1,23,false).correct_streak,0);
        assert_eq!(send(2,13,true).correct_streak,1);
        assert_eq!(send(2,9,true).correct_streak,1);
        assert_eq!(send(3,16,true).correct_streak,1);
        assert_eq!(send(4,8,true).correct_streak,2);
        assert_eq!(send(7,18,true).correct_streak,2);
        assert_eq!(send(8,7,true).wrong_status.as_deref(),Some("mastered"));
        assert_eq!(send(9,9,false).wrong_count,2);
        assert_eq!(send(9,10,true).correct_streak,0);
        crate::api::review::close_period(&db).unwrap();
        db.execute("UPDATE review_periods SET until='2026-01-09 14:00:00' WHERE uid=7",[]).unwrap();
        assert_eq!(send(9,15,true).correct_streak,1);
        assert_eq!(send(9,12,true).correct_streak,1);
        assert_eq!(send(9,16,true).correct_streak,2);
    }

    #[test]
    fn late_answers_keep_the_real_error_and_manual_mastery() {
        let db=sample_bank();
        let key = reference(&db, 1).unwrap();
        let send = |at, change| {
            let event = Event::fresh(key.clone(), at, change);
            event.validate().unwrap();
            assert!(put(&db, 7, &event, None, false).unwrap());
            assert!(!put(&db, 7, &event, None, false).unwrap());
            reconcile(&db, 7).unwrap()
        };
        let answer = |value: &str| Change::Answer {
            mode: "exam".into(),
            answer: value.into(),
            correct: value == "甲;乙",
            ms: 0,
            date: "2026-01-01 10:00:00".into(),
        };
        assert_eq!(send(10, answer("甲;乙;")), 1);
        db.execute("UPDATE wrong_questions SET reasons='保留'", [])
            .unwrap();
        assert_eq!(
            send(
                20,
                Change::Wrong {
                    mastered: true,
                    date: "2026-01-01 10:00:01".into()
                }
            ),
            1
        );
        assert_eq!(send(30, answer("　")), 0);
        assert_eq!(send(40, answer("甲;")), 0);
        assert_eq!(send(50, answer("甲;乙")), 1);
        assert_eq!(counts(&db, 7).unwrap()["unmatched"], 0);
        assert!(db.query_row("SELECT wrong_count=1 AND correct_streak=3 AND status='mastered' AND reasons='保留'
            AND (SELECT count(*) FROM learning_answers)=2 AND (SELECT count(*) FROM study_events WHERE omitted=1)=2
            FROM wrong_questions", [], |r| r.get::<_,bool>(0)).unwrap());
        db.execute("UPDATE study_events SET pending=1 WHERE omitted=1", [])
            .unwrap();
        assert!(page(&db, 7).unwrap().1.is_empty());
        assert_eq!(counts(&db, 7).unwrap()["pending"], 0);
        assert_eq!(send(60, answer("甲;丙")), 1);
        let q = db::get_q(&db, 1).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (2, 0));
        // 模拟只剩本机明细而缺了部分同步日志的旧库。不能用残缺事件重建卡片。
        db.execute("DELETE FROM study_events WHERE stamp=10", [])
            .unwrap();
        assert_eq!(send(70, answer("甲;乙")), 1);
        let q = db::get_q(&db, 1).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (2, 1));
        assert_eq!(send(80, answer("甲;丙")), 1);
        let q = db::get_q(&db, 1).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (3, 0));
    }

    #[test]
    fn guest_reset_precedes_the_current_streak() {
        let mut progress = GuestProgress::default();
        progress.add(10, false);
        for stamp in [12, 14, 16, 18] {
            progress.add(stamp, true);
        }
        assert_eq!(progress.manual_at(false, 1), Some(17));
        assert_eq!(progress.manual_at(false, 2), Some(15));
        assert_eq!(progress.manual_at(false, 0), Some(19));
        assert_eq!(progress.manual_at(true, 3), Some(19));
        progress.add(20, false);
        progress.add(22, true);
        assert_eq!(progress.manual_at(false, 1), None);
    }
}
