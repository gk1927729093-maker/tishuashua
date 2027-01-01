use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bundle<'a> {
    pub(super) banks: Vec<banks::Bank>,
    cards: Vec<Card>,
    excluded_cards: usize,
    flags: Vec<Flag>,
    night: Vec<Night>,
    images: Vec<Image>,
    #[serde(borrow)]
    photos: Vec<&'a str>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(in crate::api) struct Card<T = i64> {
    pub(in crate::api) kind: String,
    pub(in crate::api) front: String,
    pub(in crate::api) back: String,
    pub(in crate::api) hint: String,
    pub(in crate::api) marks: Option<Vec<bool>>,
    pub(in crate::api) peer: Option<T>,
    pub(in crate::api) due: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Flag {
    qid: i64,
    at: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Night {
    qid: i64,
    due: String,
    sources: i64,
    passed: Option<bool>,
    completed: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Image {
    qid: i64,
    slot: String,
    photo: usize,
}

// 旧版卡片仅有易混题保存 peer。对题目卡、笔记卡、采分点卡及语境卡，再核对广场原文。
// 在内存中只保留摘要，避免复制整篇阅读材料。原文重复出现时也只收录一次。
#[derive(Default)]
struct Protected(HashSet<[u8; 32]>);
fn tag(text: &str) -> [u8; 32] {
    Sha256::digest(text.trim().as_bytes()).into()
}
fn pieces(text: &str) -> impl Iterator<Item = &str> {
    text.split(['\n', '。', '！', '？', '.', '!', '?'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
}
impl Protected {
    // 已经移入当前账号回收站的广场原题也可能有独立快照卡。只用于排除，不能成为可恢复的题目。
    fn read(db: &Connection, uid: i64) -> Result<Self> {
        let mut guard = Self::default();
        let mut stmt = db.prepare_cached(
            "SELECT q.qtype,q.stem,q.explanation FROM questions q
            WHERE q.bank_id IN (
                SELECT id FROM banks WHERE source='plaza'
                UNION SELECT bank_id FROM bank_links WHERE source='plaza'
                UNION SELECT bank_id FROM import_jobs WHERE source_type='plaza'
            ) AND (q.id IN (SELECT id FROM available_questions)
                OR q.bank_id IN (SELECT bank FROM local_trash WHERE uid=?1)
                OR q.id IN (SELECT qid FROM question_trash WHERE uid=?1))",
        )?;
        let mut rows = stmt.query([uid])?;
        while let Some(r) = rows.next()? {
            guard.add(
                &r.get::<_, String>(0)?,
                &r.get::<_, String>(1)?,
                &r.get::<_, String>(2)?,
            );
        }
        Ok(guard)
    }
    fn add(&mut self, kind: &str, stem: &str, explanation: &str) {
        let (article, prompt) = crate::english::split(kind, stem);
        if let Some(first) = prompt.trim().lines().next() {
            self.0.insert(tag(first));
        }
        for text in [
            article,
            explanation,
            explanation
                .split_once("【听力原文】")
                .map_or("", |(_, s)| s),
        ] {
            if !text.is_empty() && self.0.insert(tag(text)) {
                self.0.extend(pieces(text).map(tag));
            }
        }
    }
    fn contains(&self, c: &Card) -> bool {
        if self.0.is_empty() {
            return false;
        }
        if c.kind == "word" {
            return c
                .back
                .split_once('\n')
                .is_some_and(|(_, s)| pieces(s).any(|x| self.0.contains(&tag(x))));
        }
        c.front
            .trim_start_matches("甲题　")
            .split("\n\n乙题　")
            .filter_map(|s| s.trim().lines().next())
            .any(|s| self.0.contains(&tag(s)))
    }
}

fn read_cards(db: &Connection, uid: i64, mut visit: impl FnMut(Card) -> Result<()>) -> Result<()> {
    let mut stmt = db.prepare_cached(
        "SELECT kind,front,back,hint,marks,peer,due FROM study_cards WHERE uid=?1 ORDER BY id",
    )?;
    let mut rows = stmt.query([uid])?;
    while let Some(r) = rows.next()? {
        visit(Card {
            kind: r.get(0)?,
            front: r.get(1)?,
            back: r.get(2)?,
            hint: r.get(3)?,
            marks: serde_json::from_str(&r.get::<_, String>(4)?)?,
            peer: r.get(5)?,
            due: r.get(6)?,
        })?;
    }
    Ok(())
}

// 逐张过滤，云同步达到容量限制时立即停止，不先把全部卡片读进内存。
pub(in crate::api) fn eligible_cards(
    db: &Connection,
    uid: i64,
    mut accept: impl FnMut(Card) -> Result<bool>,
) -> Result<usize> {
    let mut guard = None;
    let mut excluded = 0;
    read_cards(db, uid, |c| {
        let protected = match &guard {
            Some(g) => g,
            None => guard.insert(Protected::read(db, uid)?),
        };
        if protected.contains(&c) || !accept(c)? {
            excluded += 1;
        }
        Ok(())
    })?;
    Ok(excluded)
}

pub(super) fn export(
    db: &Connection,
    uid: i64,
    media: bool,
    refs: &HashMap<i64, bool>,
) -> Result<Value> {
    let mut cards = Vec::new();
    let excluded_cards = eligible_cards(db, uid, |c| {
        if c.peer.is_some_and(|id| refs.get(&id) != Some(&false)) {
            return Ok(false);
        }
        cards.push(c);
        Ok(true)
    })?;
    let mut flags = Vec::new();
    let mut s = db.prepare_cached("SELECT qid,at FROM review_flags WHERE uid=?1 ORDER BY qid")?;
    let mut rows = s.query([uid])?;
    while let Some(r) = rows.next()? {
        let qid = r.get(0)?;
        if refs.contains_key(&qid) {
            flags.push(Flag { qid, at: r.get(1)? });
        }
    }
    let mut night = Vec::new();
    let mut s = db.prepare_cached(
        "SELECT qid,due,sources,passed,completed FROM night_review WHERE uid=?1 ORDER BY qid,due",
    )?;
    let mut rows = s.query([uid])?;
    while let Some(r) = rows.next()? {
        let qid = r.get(0)?;
        if refs.contains_key(&qid) {
            night.push(Night {
                qid,
                due: r.get(1)?,
                sources: r.get(2)?,
                passed: r.get(3)?,
                completed: r.get(4)?,
            });
        }
    }
    let mut images = Vec::new();
    let mut photos = Vec::new();
    if media {
        let mut seen = HashMap::new();
        let mut ids = Vec::new();
        let mut total = 0usize;
        let mut s = db.prepare_cached(
            "SELECT m.qid,m.slot,m.photo,length(p.jpeg)
            FROM study_media m JOIN study_photos p ON p.id=m.photo
            WHERE m.uid=?1 ORDER BY m.qid,m.slot",
        )?;
        let mut rows = s.query([uid])?;
        while let Some(r) = rows.next()? {
            let qid = r.get(0)?;
            if refs.get(&qid) != Some(&false) {
                continue;
            }
            let id: i64 = r.get(2)?;
            let index = if let Some(&n) = seen.get(&id) {
                n
            } else {
                // 先核对去重后的编码体积，再逐张加载，避免在旧手机上读完整个相册才发现超限。
                let size = r.get::<_, i64>(3)?;
                check((1..=2_100_000).contains(&size))?;
                total += (size as usize).div_ceil(3) * 4 + 23;
                if total > crate::api::portable::LIMIT {
                    return Err(ApiError::bad(
                        "图片已超过迁移文件大小上限，请取消包含配图后重试。",
                    ));
                }
                let n = ids.len();
                ids.push(id);
                seen.insert(id, n);
                n
            };
            images.push(Image {
                qid,
                slot: r.get(1)?,
                photo: index,
            });
        }
        let mut photo = db.prepare_cached("SELECT jpeg FROM study_photos WHERE id=?1")?;
        for id in ids {
            let bytes = photo.query_row([id], |row| row.get::<_, Vec<u8>>(0))?;
            check(bytes.starts_with(&[255, 216, 255]) && bytes.ends_with(&[255, 217]))?;
            let mut url = String::with_capacity(23 + bytes.len().div_ceil(3) * 4);
            url.push_str("data:image/jpeg;base64,");
            STANDARD.encode_string(bytes, &mut url);
            photos.push(Value::String(url));
        }
    }
    let mut data = json!({"cards":cards,"flags":flags,"night":night,"excluded_cards":excluded_cards,"images":images});
    data["photos"] = Value::Array(photos);
    Ok(data)
}

fn date(db: &Connection, s: &str, with_time: bool) -> Result<()> {
    let sql = if with_time {
        "SELECT datetime(?1,'+0 seconds') IS ?1"
    } else {
        "SELECT date(?1,'+0 days') IS ?1"
    };
    let expected = if with_time { 19 } else { 10 };
    check(
        s.len() == expected
            && db
                .prepare_cached(sql)?
                .query_row([s], |r| r.get::<_, bool>(0))?,
    )
}
fn duplicate(out: &mut Report, same: bool) {
    if same {
        out.duplicates += 1;
    } else {
        out.conflicts += 1;
    }
}
fn identity(c: &Card, peer: Option<i64>) -> Result<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(&(
        &c.kind, &c.front, &c.back, &c.hint, peer,
    ))?)
    .into())
}

pub(in crate::api) fn validate_card<T>(db: &Connection, c: &Card<T>) -> Result<()> {
    check(
        matches!(
            c.kind.as_str(),
            "question" | "word" | "points" | "pair" | "note"
        ) && !c.front.trim().is_empty()
            && !c.back.trim().is_empty()
            && c.front.len() + c.back.len() + c.hint.len() <= 64000
            && [c.front.as_str(), &c.back, &c.hint]
                .iter()
                .all(|s| !s.contains('\0'))
            && (c.kind == "pair" || (c.peer.is_none() && c.due.is_none())),
    )?;
    if let Some(m) = &c.marks {
        check(c.kind == "points" && m.len() == c.back.split('\n').count())?;
    }
    if let Some(due) = &c.due {
        date(db, due, false)?;
    }
    Ok(())
}

fn restore_cards(
    db: &Connection,
    uid: i64,
    list: &[Card],
    refs: &HashMap<i64, bool>,
    out: &mut Report,
) -> Result<()> {
    if list.is_empty() {
        return Ok(());
    }
    let mut existing = HashMap::new();
    read_cards(db, uid, |c| {
        existing.insert(identity(&c, c.peer)?, (c.marks, c.due));
        Ok(())
    })?;
    let mut insert = db.prepare_cached(
        "INSERT INTO study_cards(uid,kind,front,back,hint,marks,peer,due)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
    )?;
    for c in list {
        validate_card(db, c)?;
        let peer = if let Some(old) = c.peer {
            check(refs.get(&old) == Some(&false))?;
            let Some(&id) = out.questions.get(&old) else {
                out.excluded_cards += 1;
                continue;
            };
            Some(id)
        } else {
            None
        };
        let id = identity(c, peer)?;
        if let Some((marks, due)) = existing.get(&id) {
            duplicate(out, *marks == c.marks && *due == c.due);
            continue;
        }
        insert.execute(params![
            uid,
            c.kind,
            c.front,
            c.back,
            c.hint,
            serde_json::to_string(&c.marks)?,
            peer,
            c.due
        ])?;
        existing.insert(id, (c.marks.clone(), c.due.clone()));
        out.cards += 1;
    }
    Ok(())
}

fn restore_images(
    db: &Connection,
    uid: i64,
    data: &Bundle<'_>,
    refs: &HashMap<i64, bool>,
    out: &mut Report,
) -> Result<()> {
    use rusqlite::OptionalExtension;
    const LIMIT: usize = 6 * 1024 * 1024;
    let mut groups = vec![Vec::new(); data.photos.len()];
    let mut slots = HashSet::new();
    for item in &data.images {
        check(
            refs.get(&item.qid) == Some(&false)
                && slots.insert((item.qid, &item.slot))
                && (matches!(item.slot.as_str(), "source" | "stem")
                    || (item.slot.len() == 1 && item.slot.as_bytes()[0].is_ascii_uppercase()))
                && item.photo < groups.len(),
        )?;
        groups[item.photo].push(item);
    }
    let mut sums = HashMap::new();
    let mut existing = db.prepare_cached(
        "SELECT p.jpeg=?4 FROM study_media m JOIN study_photos p ON p.id=m.photo
        WHERE m.qid=?1 AND m.uid=?2 AND m.slot=?3",
    )?;
    let mut sizes = db.prepare_cached(
        "SELECT COALESCE(sum(length(p.jpeg)),0) FROM study_media m JOIN study_photos p
        ON p.id=m.photo WHERE m.qid=?1 AND m.uid=?2 AND m.slot!='source'",
    )?;
    let mut store = db.prepare_cached("INSERT INTO study_photos(jpeg) VALUES(?1)")?;
    let mut link =
        db.prepare_cached("INSERT INTO study_media(qid,uid,slot,photo) VALUES(?1,?2,?3,?4)")?;
    for (items, raw) in groups.into_iter().zip(&data.photos) {
        check(!items.is_empty())?;
        let bytes = media::jpeg(raw)?;
        let mut photo = None;
        for i in items {
            if i.slot != "source" {
                let size = sums.entry(i.qid).or_insert(0usize);
                *size += bytes.len();
                check(*size <= LIMIT)?;
            }
            let Some(&qid) = out.questions.get(&i.qid) else {
                continue;
            };
            if let Some(same) = existing
                .query_row(params![qid, uid, i.slot, bytes], |r| r.get::<_, bool>(0))
                .optional()?
            {
                duplicate(out, same);
                continue;
            }
            if i.slot != "source"
                && sizes.query_row(params![qid, uid], |r| r.get::<_, i64>(0))?
                    > (LIMIT - bytes.len()) as i64
            {
                out.conflicts += 1;
                continue;
            }
            // 同一来源页可关联多道题。只有首个真正需要恢复的引用才创建图片。
            let id = if let Some(p) = photo {
                p
            } else {
                let p = store.insert([&bytes])?;
                photo = Some(p);
                p
            };
            link.execute(params![qid, uid, i.slot, id])?;
            out.images += 1;
        }
    }
    Ok(())
}

pub(super) fn restore(
    db: &Connection,
    uid: i64,
    data: &Bundle<'_>,
    refs: &HashMap<i64, bool>,
    out: &mut Report,
) -> Result<()> {
    check(data.excluded_cards <= i32::MAX as usize)?;
    out.excluded_cards = data.excluded_cards;
    restore_cards(db, uid, &data.cards, refs, out)?;
    let mut seen = HashSet::new();
    let mut flag = db.prepare_cached(
        "INSERT INTO review_flags(uid,qid,at) VALUES(?1,?2,?3) ON CONFLICT DO NOTHING",
    )?;
    let mut same = db.prepare_cached("SELECT at=?3 FROM review_flags WHERE uid=?1 AND qid=?2")?;
    for f in &data.flags {
        check(refs.contains_key(&f.qid) && seen.insert(f.qid))?;
        date(db, &f.at, true)?;
        let Some(&qid) = out.questions.get(&f.qid) else {
            continue;
        };
        if flag.execute(params![uid, qid, f.at])? == 1 {
            out.flags += 1;
        } else {
            duplicate(out, same.query_row(params![uid, qid, f.at], |r| r.get(0))?);
        }
    }
    let mut nights = HashSet::new();
    let mut open = HashSet::new();
    let mut add = db.prepare_cached(
        "INSERT INTO night_review(uid,qid,due,sources,passed,completed)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT DO NOTHING",
    )?;
    let mut same = db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM night_review WHERE uid=?1 AND qid=?2 AND due=?3
        AND sources=?4 AND passed IS ?5 AND completed IS ?6)",
    )?;
    for n in &data.night {
        check(
            refs.contains_key(&n.qid)
                && nights.insert((n.qid, &n.due))
                && (1..=3).contains(&n.sources)
                && n.passed.is_some() == n.completed.is_some()
                && (n.passed.is_some() || open.insert(n.qid)),
        )?;
        date(db, &n.due, false)?;
        if let Some(done) = &n.completed {
            date(db, done, false)?;
            check(done >= &n.due)?;
        }
        let Some(&qid) = out.questions.get(&n.qid) else {
            continue;
        };
        let fields = params![uid, qid, n.due, n.sources, n.passed, n.completed];
        if add.execute(fields)? == 1 {
            out.night += 1;
        } else {
            duplicate(out, same.query_row(fields, |r| r.get(0))?);
        }
    }
    restore_images(db, uid, data, refs, out)
}
