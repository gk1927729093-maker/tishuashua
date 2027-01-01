//! 对照页只在本机内存中暂存差异。学习资料只产生布尔标记，不发送到题库服务器。
//! 每份对照绑定学习空间、本次登录、题库关联与版本，确认更新前还要复核服务端。
use super::*;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(10 * 60);
const PAGE: usize = 12;
const PAGE_BYTES: usize = 512 * 1024;

#[derive(Clone, Default)]
pub(crate) struct Cache(Arc<Mutex<VecDeque<Preview>>>);

#[derive(PartialEq, Eq)]
pub(super) struct Scope {
    uid: i64,
    device: Option<i64>,
    bank: i64,
    stamp: i64,
    origin: String,
    remote: i64,
    local_rev: i64,
    revision: i64,
}

impl Scope {
    pub(super) fn new(
        uid: i64,
        cfg: &cloud::CloudConfig,
        bank: &local::Bank,
        rev: i64,
    ) -> Result<Self> {
        let link = bank
            .link
            .as_ref()
            .filter(|l| l.accessible(uid))
            .ok_or_else(forbidden)?;
        Ok(Self {
            uid,
            device: cfg.device_id,
            bank: bank.id,
            stamp: bank.stamp,
            origin: link.scope.clone(),
            remote: link.remote,
            local_rev: link.rev,
            revision: rev,
        })
    }
}

#[derive(Serialize, Default, PartialEq, Eq, Clone, Copy)]
struct Mark {
    note: bool,
    bookmarked: bool,
    wrong: bool,
    flagged: bool,
    practiced: bool,
}
impl Mark {
    fn priority(&self) -> u8 {
        if self.note || self.bookmarked || self.wrong {
            0
        } else if self.flagged || self.practiced {
            1
        } else {
            2
        }
    }
}
type Marks = HashMap<i64, Mark>;

fn marks(db: &Connection, uid: i64, bank: i64, retained_only: bool) -> Result<Marks> {
    let mut stmt=db.prepare_cached("SELECT q.id,trim(q.note)<>'',q.bookmarked<>0,
        EXISTS(SELECT 1 FROM wrong_questions w WHERE w.question_id=q.id AND w.status='active' AND w.wrong_count>0
            AND EXISTS(SELECT 1 FROM learning_answers a WHERE a.question_id=q.id AND a.is_correct=0)),
        EXISTS(SELECT 1 FROM review_flags f WHERE f.qid=q.id AND f.uid=?1),
        EXISTS(SELECT 1 FROM learning_answers a WHERE a.question_id=q.id)
        FROM available_questions q WHERE q.bank_id=?2 AND
        (NOT ?3 OR q.id IN (SELECT qid FROM bank_link_items WHERE bank_id=?2 AND position<0))")?;
    let mut rows = stmt.query(params![uid, bank, retained_only])?;
    let mut out = HashMap::new();
    while let Some(r) = rows.next()? {
        let m = Mark {
            note: r.get(1)?,
            bookmarked: r.get(2)?,
            wrong: r.get(3)?,
            flagged: r.get(4)?,
            practiced: r.get(5)?,
        };
        if m.priority() < 2 {
            out.insert(r.get(0)?, m);
        }
    }
    Ok(out)
}

#[derive(Serialize)]
struct Entry {
    kind: &'static str,
    index: Option<usize>,
    old_index: Option<usize>,
    qid: Option<i64>,
    before: Option<AiQuestion>,
    after: Option<AiQuestion>,
    #[serde(flatten)]
    mark: Mark,
    affected: bool,
    pending: bool,
    reason: &'static str,
}

impl Entry {
    fn new(
        old: Option<(Option<usize>, local::Row)>,
        new: Option<(usize, AiQuestion)>,
        info: &Marks,
        conflict: bool,
    ) -> Self {
        let qid = old.as_ref().map(|(_, q)| q.id);
        let mark = qid
            .and_then(|id| info.get(&id).copied())
            .unwrap_or_default();
        let (kind, reason) = match (old.is_some(), new.is_some(), conflict) {
            (true, _, true) => ("conflict", "本机题目有改动，更新前请先核对。"),
            (false, _, true) => ("conflict", "原题已不在本机，无法确认与新版的对应关系。"),
            (true, false, _) => ("retained", "新版未找到对应题目，原题和学习记录保留在本机。"),
            (false, true, _) => ("added", "新版新增题目。"),
            _ => ("changed", ""),
        };
        Self {
            kind,
            reason,
            qid,
            old_index: old.as_ref().and_then(|p| p.0),
            index: new.as_ref().map(|p| p.0),
            before: old.map(|(_, r)| r.q),
            after: new.map(|(_, q)| q),
            mark,
            affected: mark.priority() < 2,
            pending: conflict || kind == "retained",
        }
    }
}
struct Preview {
    id: String,
    created: Instant,
    scope: Scope,
    changes: u64,
    marks: Marks,
    items: Vec<Entry>,
}
fn stale() -> ApiError {
    ApiError::conflict("题库、学习标记或登录状态已变化，或预览已过期。请重新查看变化。")
}
fn sort(items: &mut [Entry]) {
    items.sort_by_key(|e| {
        (
            e.mark.priority(),
            e.index.or(e.old_index).unwrap_or(usize::MAX),
            e.qid,
        )
    });
}
fn page(
    id: Option<&str>,
    items: &[Entry],
    filter: &str,
    offset: usize,
    read: Option<(&Connection, i64)>,
) -> Result<Value> {
    if !matches!(filter, "all" | "mine" | "pending") {
        return Err(ApiError::bad("未知的题目筛选条件。"));
    }
    let (mut affected, mut pending, mut matched) = (0, 0, 0);
    let mut part = Vec::new();
    let mut bytes = 0;
    for x in items {
        affected += usize::from(x.affected);
        pending += usize::from(x.pending);
        if filter == "mine" && !x.affected || filter == "pending" && !x.pending {
            continue;
        }
        if matched >= offset && part.len() < PAGE && bytes < PAGE_BYTES {
            let mut data = serde_json::to_value(x)?;
            if let Some((db, bank)) = read {
                data["before"] = serde_json::to_value(local::retained_item(
                    db,
                    bank,
                    x.qid.ok_or_else(changed)?,
                )?)?;
            }
            let len = serde_json::to_vec(&data)?.len();
            if part.is_empty() || bytes + len <= PAGE_BYTES {
                part.push(data);
            }
            bytes += len;
        }
        matched += 1;
    }
    if offset > matched {
        return Err(stale());
    }
    let end = offset + part.len();
    Ok(
        json!({"impact_id":id,"total":items.len(),"affected":affected,"pending":pending,
        "matched":matched,"offset":offset,"next":(end<matched).then_some(end),"items":part}),
    )
}

// position>=0 为新版的零基顺序。负数为本机保留题，旧版 -1 未记录原位置，
// 其余按首次保留时的序号解码，后续更新不会用重排后的本机位置覆盖原序号。
fn previous_number(pos: i64) -> Option<usize> {
    if pos >= 0 {
        return usize::try_from(pos).ok()?.checked_add(1);
    }
    pos.checked_neg()?
        .checked_sub(1)
        .and_then(|v| usize::try_from(v).ok())
        .filter(|n| *n > 0)
}

impl Cache {
    pub(super) fn save(
        &self,
        db: &Connection,
        scope: Scope,
        rows: Vec<local::Row>,
        plan: Vec<updates::Planned>,
        conflicts: &HashSet<i64>,
        missing: usize,
    ) -> Result<Value> {
        let info = marks(db, scope.uid, scope.bank, false)?;
        let original = db
            .prepare_cached(
                "SELECT qid,position FROM bank_link_items WHERE bank_id=?1 AND position<0",
            )?
            .query_map([scope.bank], |r| {
                Ok((r.get::<_, i64>(0)?, previous_number(r.get(1)?)))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let mut prior = rows
            .into_iter()
            .enumerate()
            .map(|(i, r)| {
                (
                    r.id,
                    (original.get(&r.id).copied().unwrap_or(Some(i + 1)), r),
                )
            })
            .collect::<HashMap<_, _>>();
        let mut entries = Vec::new();
        for (i, item) in plan.into_iter().enumerate() {
            let old = item.id.and_then(|id| prior.remove(&id));
            let conflict = item.id.is_some_and(|id| conflicts.contains(&id)) || item.missing;
            if item.changed || conflict {
                entries.push(Entry::new(
                    old,
                    Some((i + 1, item.question)),
                    &info,
                    conflict,
                ));
            }
        }
        for (qid, row) in prior {
            entries.push(Entry::new(Some(row), None, &info, conflicts.contains(&qid)));
        }
        // 旧题与旧关联均已被移除时，不猜测原题内容或错配到同一道新题上。
        if missing > 0 {
            let mut entry = Entry::new(None, None, &info, true);
            entry.reason = "部分旧题的本机关联已丢失，无法逐一确定原题。请另行下载新版核对。";
            entries.push(entry);
        }
        sort(&mut entries);
        let id = format!("{:032x}", rand::random::<u128>());
        let first = page(Some(&id), &entries, "all", 0, None)?;
        let mut active = self.0.lock().unwrap();
        // 一台手机只需保留当前账号最近两份对照，避免反复预检积压完整题库。
        active.retain(|p| {
            p.scope.uid == scope.uid && p.scope.device == scope.device && p.created.elapsed() < TTL
        });
        while active.len() >= 2 {
            active.pop_front();
        }
        active.push_back(Preview {
            id: id.clone(),
            created: Instant::now(),
            scope,
            changes: db.total_changes(),
            marks: info,
            items: entries,
        });
        let weak = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(queue) = weak.upgrade() {
                queue.lock().unwrap().retain(|p| p.id != id);
            }
        });
        Ok(first)
    }
    pub(super) fn check(
        &self,
        db: &Connection,
        scope: &Scope,
        id: &str,
        page_request: Option<(&str, usize)>,
    ) -> Result<Value> {
        let mut queue = self.0.lock().unwrap();
        let entry = queue
            .iter_mut()
            .find(|p| p.id == id && p.scope == *scope && p.created.elapsed() < TTL)
            .ok_or_else(stale)?;
        if db.total_changes() != entry.changes || page_request.is_none() {
            if marks(db, scope.uid, scope.bank, false)? != entry.marks {
                return Err(stale());
            }
            entry.changes = db.total_changes();
        }
        if let Some((filter, offset)) = page_request {
            page(Some(id), &entry.items, filter, offset, None)
        } else {
            Ok(Value::Null)
        }
    }
}

pub(super) fn hidden(db: &Connection, bank: i64) -> Result<()> {
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM visible_question_trash WHERE bank_id=?1)",
        [bank],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ApiError::conflict(
            "这套题库有题目在回收站。请先恢复，再重新查看更新。",
        ));
    }
    Ok(())
}

pub(super) fn retained(
    db: &Connection,
    uid: i64,
    b: &local::Bank,
    filter: &str,
    offset: usize,
) -> Result<Value> {
    b.link
        .as_ref()
        .filter(|link| link.accessible(uid))
        .ok_or_else(forbidden)?;
    // 翻页只读取当前页的题面。排序和筛选只需题号、序号及个人状态。
    let info = marks(db, uid, b.id, true)?;
    let mut stmt = db.prepare_cached(
        "SELECT q.id,i.position FROM bank_link_items i JOIN available_questions q ON q.id=i.qid
        WHERE i.bank_id=?1 AND q.bank_id=?1 AND i.position<0 ORDER BY q.sort_index,q.id",
    )?;
    let mut entries = stmt
        .query_map([b.id], |r| {
            let qid = r.get::<_, i64>(0)?;
            let mark = info.get(&qid).copied().unwrap_or_default();
            let position = previous_number(r.get(1)?);
            Ok(Entry {
                kind: "retained",
                index: None,
                old_index: position,
                qid: Some(qid),
                before: None,
                after: None,
                mark,
                affected: mark.priority() < 2,
                pending: true,
                reason: "新版未找到对应题目，原题和学习记录保留在本机。",
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    sort(&mut entries);
    page(None, &entries, filter, offset, Some((db, b.id)))
}
pub(super) fn summary(db: &Connection, uid: i64, banks: &[local::Bank]) -> Result<Vec<Value>> {
    let mut stmt = db.prepare_cached(
        "SELECT i.bank_id,count(*) FROM bank_link_items i JOIN available_questions q ON q.id=i.qid
        WHERE i.position<0 GROUP BY i.bank_id",
    )?;
    let counts = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    Ok(banks
        .iter()
        .filter(|b| b.link.as_ref().is_some_and(|l| l.accessible(uid)))
        .filter_map(|b| {
            counts
                .get(&b.id)
                .map(|n| json!({"bank_id":b.id,"name":b.name,"retained_count":n}))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn stable_retained_index_and_legacy_unknown() {
        assert_eq!(super::previous_number(0), Some(1));
        assert_eq!(super::previous_number(-1), None);
        assert_eq!(super::previous_number(-2), Some(1));
        assert_eq!(super::previous_number(-21), Some(20));
    }
}
