use super::*;

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Local {
    plans: Option<Plans>,
    pace: Option<Pace>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Plans {
    courses: BTreeMap<i64, Plan>,
    subject: Option<i64>,
    budget: Option<u16>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Pace {
    enabled: bool,
    seconds: u16,
    special: BTreeMap<i64, u16>,
}

// 复用学习同步的题库引用。版本化题库可保留旧引用，故另核对题干、选项和答案，避免落到已修改的题上。
fn question(
    db: &Connection,
    id: Option<i64>,
    key: Option<&str>,
    private: bool,
) -> Result<Option<(i64, Link)>> {
    let filter = if id.is_some() { "q.id=?1" } else { "r.ref=?1" };
    let mut stmt = db.prepare_cached(&format!(
        "SELECT q.id,r.ref,q.qtype,q.stem,q.options,q.answer,q.chapter
        FROM study_refs r JOIN available_questions q ON r.qid=q.id AND r.bank=q.bank_id
        LEFT JOIN bank_links b ON b.bank_id=r.bank
        WHERE {filter} AND (b.uid IS NULL OR b.uid=(SELECT uid FROM study_current))
        AND NOT EXISTS(SELECT 1 FROM bank_link_items i WHERE i.qid=q.id AND i.position<0)
        AND (NOT ?2 OR EXISTS(SELECT 1 FROM portable_banks p WHERE p.id=r.bank))"
    ))?;
    let mut rows = if let Some(id) = id {
        stmt.query(params![id, private])?
    } else {
        stmt.query(params![key, private])?
    };
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let mut sha = Sha256::new();
    for col in 2..=6 {
        let text = row.get_ref(col)?.as_bytes().map_err(|_| invalid())?;
        sha.update((text.len() as u64).to_be_bytes());
        sha.update(text);
    }
    Ok(Some((
        row.get(0)?,
        Link {
            key: row.get(1)?,
            check: format!("{:x}", sha.finalize()),
        },
    )))
}

fn bank(db: &Connection, id: Option<i64>, key: Option<&str>) -> Result<Option<(i64, String)>> {
    let filter = if id.is_some() {
        "r.bank=?1"
    } else {
        "r.scope=?1"
    };
    let mut s = db.prepare_cached(&format!(
        "SELECT r.bank,r.scope FROM study_refs r
        JOIN available_questions q ON q.id=r.qid AND q.bank_id=r.bank
        LEFT JOIN bank_links l ON l.bank_id=r.bank WHERE {filter}
        AND (l.uid IS NULL OR l.uid=(SELECT uid FROM study_current))
        AND NOT EXISTS(SELECT 1 FROM bank_link_items i WHERE i.qid=q.id AND i.position<0) LIMIT 1"
    ))?;
    let read = |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?));
    Ok(if let Some(id) = id {
        s.query_row([id], read)
    } else {
        s.query_row([key], read)
    }
    .optional()?)
}

#[derive(Serialize, Default)]
struct Count {
    added: usize,
    same: usize,
    conflicts: usize,
    skipped: usize,
    examples: Vec<String>,
}
type Stats = BTreeMap<Kind, Count>;
pub(super) struct Here {
    items: Index,
    stats: Stats,
}

pub(super) fn collect(db: &Connection, req: &Request) -> Result<Here> {
    let uid = req.account_id;
    if uid <= 0 || profiles::current(db)? != uid {
        return Err(stale());
    }
    if req.local.plans.is_some() && !req.selected.contains(&Kind::Plans)
        || req.local.pace.is_some() && !req.selected.contains(&Kind::Pace)
    {
        return Err(invalid());
    }
    profiles::prepare(db)?;
    let mut items = Index::new();
    let mut stats = Stats::new();
    let mut bytes = 0;
    for kind in &req.selected {
        let mut count = Count::default();
        let mut add = |item: Item| -> Result<()> {
            item.validate(db)?;
            let key = item.key()?;
            if !items.contains_key(&key) {
                bytes += serde_json::to_vec(&item)?.len() + 1;
                if bytes > LIMIT || items.len() >= MAX {
                    return Err(too_large());
                }
                items.insert(key, item);
            }
            Ok(())
        };
        match kind {
            Kind::Plans => {
                if let Some(p) = &req.local.plans {
                    if let Some(n) = p.budget {
                        add(Item::Budget(n))?
                    }
                    if let Some(id) = p.subject {
                        if let Some((_, scope)) = bank(db, Some(id), None)? {
                            add(Item::Subject(scope))?
                        } else {
                            count.skipped += 1
                        }
                    }
                    for (&id, plan) in &p.courses {
                        if let Some((_, scope)) = bank(db, Some(id), None)? {
                            add(Item::Course {
                                bank: scope,
                                plan: plan.clone(),
                            })?
                        } else {
                            count.skipped += 1
                        }
                    }
                }
            }
            Kind::Pace => {
                if let Some(p) = &req.local.pace {
                    add(Item::Clock {
                        enabled: p.enabled,
                        seconds: p.seconds,
                    })?;
                    for (&id, &seconds) in &p.special {
                        if let Some((_, link)) = question(db, Some(id), None, false)? {
                            add(Item::Special {
                                question: link,
                                seconds,
                            })?
                        } else {
                            count.skipped += 1
                        }
                    }
                }
            }
            Kind::Cards => {
                count.skipped = portability::eligible_cards(db, uid, |c| {
                    let peer = if let Some(id) = c.peer {
                        let Some((_, link)) = question(db, Some(id), None, true)? else {
                            return Ok(false);
                        };
                        Some(link)
                    } else {
                        None
                    };
                    add(Item::Card(Card {
                        kind: c.kind,
                        front: c.front,
                        back: c.back,
                        hint: c.hint,
                        marks: c.marks,
                        due: c.due,
                        peer,
                    }))?;
                    Ok(true)
                })?;
            }
            Kind::Flags => {
                let mut s = db.prepare_cached("SELECT qid,at FROM review_flags WHERE uid=?1")?;
                let mut rows = s.query([uid])?;
                while let Some(row) = rows.next()? {
                    if let Some((_, link)) = question(db, Some(row.get(0)?), None, false)? {
                        add(Item::Flag {
                            question: link,
                            at: row.get(1)?,
                        })?
                    } else {
                        count.skipped += 1
                    }
                }
            }
        }
        stats.insert(*kind, count);
    }
    Ok(Here { items, stats })
}

impl Item {
    fn resolve(&self, db: &Connection) -> Result<Option<i64>> {
        let link = match self {
            Self::Course { bank: scope, .. } | Self::Subject(scope) => {
                return Ok(bank(db, None, Some(scope))?.map(|v| v.0))
            }
            Self::Card(c) => match &c.peer {
                Some(v) => v,
                None => return Ok(Some(0)),
            },
            Self::Special { question, .. } | Self::Flag { question, .. } => question,
            _ => return Ok(Some(0)),
        };
        Ok(
            question(db, None, Some(&link.key), self.kind() == Kind::Cards)?
                .filter(|(_, v)| v == link)
                .map(|v| v.0),
        )
    }
    fn describe(&self, db: &Connection) -> Result<String> {
        let name = || -> Result<String> {
            let id = self.resolve(db)?.unwrap_or(0);
            Ok(db
                .prepare_cached("SELECT substr(name,1,24) FROM available_banks WHERE id=?1")?
                .query_row([id], |r| r.get(0))
                .optional()?
                .unwrap_or_else(|| "未匹配的题库".into()))
        };
        Ok(match self {
            Self::Course { plan, .. } => format!(
                "{} · {} · {} 分钟 · 预留 {} 天{}",
                name()?,
                plan.date,
                plan.target,
                plan.reserve,
                if plan.archived { " · 已归档" } else { "" }
            ),
            Self::Budget(n) => format!("每日目标 {n} 分钟"),
            Self::Subject(_) => format!("快练科目 {}", name()?),
            Self::Clock { enabled, seconds } => format!(
                "定时{} · {}",
                if *enabled { "开启" } else { "关闭" },
                if *seconds == 0 {
                    "默认手动翻题".to_string()
                } else {
                    format!("默认 {seconds} 秒")
                }
            ),
            Self::Special { seconds, .. } => {
                let id = self.resolve(db)?.ok_or_else(stale)?;
                let prompt: String = db
                    .prepare_cached(
                        "SELECT substr(stem,1,18) FROM available_questions WHERE id=?1",
                    )?
                    .query_row([id], |r| r.get(0))?;
                format!("{} · 单题定时 {seconds} 秒", prompt)
            }
            Self::Card(c) => format!(
                "{} · {}{}",
                c.front.chars().take(22).collect::<String>(),
                c.marks
                    .as_ref()
                    .map(|m| {
                        let points = m
                            .iter()
                            .enumerate()
                            .filter(|(_, v)| **v)
                            .map(|(i, _)| (i + 1).to_string())
                            .take(6)
                            .collect::<Vec<_>>();
                        if points.is_empty() {
                            "未勾选".into()
                        } else {
                            format!("勾选第 {} 项", points.join("、"))
                        }
                    })
                    .unwrap_or_else(|| "复习卡".into()),
                c.due
                    .as_ref()
                    .map(|v| format!(" · {v}"))
                    .unwrap_or_default()
            ),
            Self::Flag { .. } => "存疑".into(),
        })
    }
    fn preference(&self, local: &mut Local, id: i64) {
        match self {
            Self::Course { plan, .. } => {
                local
                    .plans
                    .get_or_insert_with(Plans::default)
                    .courses
                    .insert(id, plan.clone());
            }
            Self::Subject(_) => local.plans.get_or_insert_with(Plans::default).subject = Some(id),
            Self::Budget(n) => local.plans.get_or_insert_with(Plans::default).budget = Some(*n),
            Self::Clock { enabled, seconds } => {
                let pace = local.pace.get_or_insert_with(Pace::default);
                pace.enabled = *enabled;
                pace.seconds = *seconds;
            }
            Self::Special { seconds, .. } => {
                local
                    .pace
                    .get_or_insert_with(Pace::default)
                    .special
                    .insert(id, *seconds);
            }
            _ => {}
        }
    }
    fn restore(&self, db: &Connection, uid: i64, id: i64, conflict: bool) -> Result<()> {
        match self {
            Self::Flag { at, .. } => {
                db.prepare_cached("INSERT INTO review_flags(uid,qid,at) VALUES(?1,?2,?3)")?
                    .execute(params![uid, id, at])?;
            }
            Self::Card(c) => {
                let peer = (id > 0).then_some(id);
                let sql = if conflict {
                    "UPDATE study_cards SET marks=?6,due=?7 WHERE uid=?1 AND kind=?2 AND front=?3 AND back=?4 AND hint=?5 AND peer IS ?8"
                } else {
                    "INSERT INTO study_cards(uid,kind,front,back,hint,marks,due,peer) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)"
                };
                let n = db.prepare_cached(sql)?.execute(params![
                    uid,
                    c.kind,
                    c.front,
                    c.back,
                    c.hint,
                    serde_json::to_string(&c.marks)?,
                    c.due,
                    peer
                ])?;
                if n != 1 {
                    return Err(ApiError::conflict(
                        "本机有多张相同的复习卡，请先保留原有自评。",
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub(super) fn review(
    db: &Connection,
    req: &Request,
    session: &str,
    here: Here,
    cloud: Index,
) -> Result<(Value, Option<Exchange>)> {
    let uid = req.account_id;
    let upload = req.mode == Mode::Upload;
    let Here { items, mut stats } = here;
    let (source, destination) = if upload {
        (&items, &cloud)
    } else {
        (&cloud, &items)
    };
    let mut local = req.local.clone();
    let mut overwrite = req.local.clone();
    let mut changes = Vec::new();
    let mut mapping = Vec::new();
    let mut applied = 0;
    for (key, item) in source {
        let count = stats.get_mut(&item.kind()).ok_or_else(invalid)?;
        if !upload
            && matches!(item, Item::Subject(_))
            && req
                .local
                .plans
                .as_ref()
                .is_some_and(|p| p.subject.is_some())
            && !items.contains_key(key)
        {
            // 当前选科所指题库已隐藏，待恢复后再比较，避免误判成空设置。
            count.skipped += 1;
            continue;
        }
        let Some(id) = (if upload { Some(0) } else { item.resolve(db)? }) else {
            count.skipped += 1;
            continue;
        };
        let conflict = if let Some(previous) = destination.get(key) {
            if previous == item || matches!(item, Item::Flag { .. }) {
                count.same += 1;
                continue;
            }
            if count.examples.len() < 3 {
                count.examples.push(format!(
                    "现有 {}。拟改为 {}。",
                    previous.describe(db)?,
                    item.describe(db)?
                ));
            }
            count.conflicts += 1;
            true
        } else {
            count.added += 1;
            false
        };
        mapping.push((key, id));
        let accept = !conflict || req.replace.contains(&item.kind());
        if !upload {
            item.preference(&mut overwrite, id);
            if accept {
                item.preference(&mut local, id)
            }
        }
        if accept {
            changes.push((item, id, conflict));
        }
    }
    let stamp = match &req.token {
        Some(v) => v
            .split_once('.')
            .and_then(|(t, _)| t.parse::<i64>().ok())
            .filter(|t| *t <= now() && *t >= now() - 600_000)
            .ok_or_else(stale)?,
        None => now(),
    };
    let token = format!(
        "{stamp}.{}",
        hash((
            stamp,
            uid,
            &req.mode,
            &req.selected,
            &req.local,
            &items,
            &cloud,
            &mapping,
            &stats,
            session
        ))?
    );
    let mut patch = None;
    if let Some(expected) = &req.token {
        if &token != expected {
            return Err(stale());
        }
        applied = changes.len();
        if upload && applied > 0 {
            patch = Some(Exchange {
                selected: req.selected.clone(),
                base: Some(hash(&cloud)?),
                changes: changes
                    .into_iter()
                    .map(|(item, _, _)| item.clone())
                    .collect(),
            })
        } else if !upload {
            for (item, id, conflict) in changes {
                item.restore(db, uid, id, conflict)?;
            }
        }
    }
    let mut data = json!({"account_id":uid,"stats":stats,"applied":applied,"token":token});
    if !upload {
        data["local"] = serde_json::to_value(local)?;
        if req.token.is_none() {
            data["overwrite"] = serde_json::to_value(overwrite)?;
        }
    }
    Ok((data, patch))
}
