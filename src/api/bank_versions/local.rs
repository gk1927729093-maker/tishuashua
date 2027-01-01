use super::*;

#[derive(Debug)]
pub(super) struct Row {
    pub id: i64,
    pub q: AiQuestion,
}
impl Row {
    pub fn snapshot(&self) -> String {
        snapshot(&self.q)
    }
}

pub(super) fn snapshot(q: &AiQuestion) -> String {
    hash(serde_json::to_vec(q).expect("本机题目可序列化"))
}

fn read_row(r: &rusqlite::Row<'_>) -> Result<Row> {
    Ok(Row {
        id: r.get(0)?,
        q: AiQuestion {
            qtype: r.get(1)?,
            stem: r.get(2)?,
            passage: String::new(),
            options: serde_json::from_str(&r.get::<_, String>(3)?)
                .map_err(|_| ApiError::bad("本机选项格式有误，已停止本次操作。"))?,
            answer: r.get(4)?,
            explanation: r.get(5)?,
            chapter: r.get(6)?,
            knowledge: r.get(7)?,
            difficulty: Some(r.get(8)?),
            tags: r.get(9)?,
            source: r.get(10)?,
        },
    })
}

pub(super) fn retained_item(db: &Connection, bank: i64, qid: i64) -> Result<AiQuestion> {
    let mut stmt = db.prepare_cached(
        "SELECT id,qtype,stem,options,answer,explanation,chapter,knowledge,difficulty,tags,source
        FROM available_questions WHERE id=?1 AND bank_id=?2 AND EXISTS(
          SELECT 1 FROM bank_link_items WHERE qid=?1 AND bank_id=?2 AND position<0)",
    )?;
    let mut rows = stmt.query(params![qid, bank])?;
    Ok(read_row(rows.next()?.ok_or_else(changed)?)?.q)
}

pub(super) fn rows(db: &Connection, bank: i64) -> Result<Vec<Row>> {
    let mut stmt = db.prepare_cached(
        "SELECT id,qtype,stem,options,answer,explanation,chapter,knowledge,difficulty,tags,source
         FROM bank_questions WHERE bank_id=?1 ORDER BY sort_index,id",
    )?;
    let mut rows = stmt.query([bank])?;
    let mut items = Vec::new();
    while let Some(r) = rows.next()? {
        items.push(read_row(r)?);
    }
    Ok(items)
}

pub(super) struct Bank {
    pub id: i64,
    pub name: String,
    pub count: usize,
    pub origin: String,
    pub stamp: i64,
    pub link: Option<Link>,
    pub auto: bool,
    pub last_backup: i64,
    pub job: String,
}
pub(super) struct Link {
    pub remote: i64,
    pub source: String,
    pub owner: i64,
    pub rev: i64,
    pub stamp: i64,
    pub count: usize,
    pub scope: String,
}
impl Link {
    pub fn accessible(&self, uid: i64) -> bool {
        (self.source == "cloud" && self.owner == uid) || (self.source == "plaza" && uid > 0)
    }
}
impl Bank {
    pub fn legacy(&self) -> bool {
        self.link.is_none()
            && self.count > 0
            && match self.origin.as_str() {
                "cloud" => self.job.starts_with("云题库："),
                "plaza" => self.job.starts_with("广场题库："),
                _ => false,
            }
    }
    pub fn mark(&self, db: &Connection) -> Result<String> {
        let cached = db
            .prepare_cached("SELECT digest FROM bank_digest WHERE bank_id=?1 AND stamp=?2")?
            .query_row(params![self.id, self.stamp], |r| r.get::<_, String>(0))
            .optional()?;
        if let Some(mark) = cached {
            return Ok(mark);
        }
        let qs = rows(db, self.id)?
            .into_iter()
            .map(|q| q.q)
            .collect::<Vec<_>>();
        let mark = content_mark(&qs);
        db.execute(
            "INSERT OR REPLACE INTO bank_digest VALUES(?1,?2,?3)",
            params![self.id, self.stamp, mark],
        )?;
        Ok(mark)
    }
    fn matches(&self, db: &Connection, catalog: &Catalog) -> Result<Option<(Edition, bool)>> {
        if !self.legacy() {
            return Ok(None);
        }
        let mark = self.mark(db)?;
        let source = if self.origin == "cloud" {
            &catalog.private
        } else {
            &catalog.public
        };
        let Some((_, name)) = self.job.split_once('：') else {
            return Ok(None);
        };
        let mut candidates = source
            .iter()
            .filter(|e| e.name == name && (mark == e.current || mark == e.initial));
        let Some(e) = candidates.next() else {
            return Ok(None);
        };
        if candidates.next().is_some() {
            return Ok(None);
        }
        Ok(Some((e.clone(), e.current == mark)))
    }
}

pub(super) fn inventory(db: &Connection, uid: i64, one: Option<i64>) -> Result<Vec<Bank>> {
    let mut stmt=db.prepare_cached("SELECT b.id,b.name,b.source,s.stamp,
       (SELECT count(*) FROM questions q WHERE q.bank_id=b.id),
       l.remote_id,l.source,l.uid,l.revision,l.content_stamp,l.item_count,l.scope,
       COALESCE(a.enabled,0),COALESCE(a.last_backup,0),
       COALESCE((SELECT j.file_name FROM import_jobs j WHERE j.bank_id=b.id AND j.source_type=b.source
            AND j.status='done' ORDER BY id LIMIT 1),'')
       FROM available_banks b JOIN bank_stamps s ON s.bank_id=b.id
       LEFT JOIN bank_links l ON l.bank_id=b.id LEFT JOIN bank_auto a ON a.bank_id=b.id AND a.uid=?1
       WHERE (?2 IS NULL OR b.id=?2) ORDER BY b.updated_at DESC,b.id DESC")?;
    let list = stmt
        .query_map(params![uid, one], |r| {
            let link = if let Some(remote) = r.get::<_, Option<i64>>(5)? {
                Some(Link {
                    remote,
                    source: r.get(6)?,
                    owner: r.get(7)?,
                    rev: r.get(8)?,
                    stamp: r.get(9)?,
                    count: r.get::<_, u32>(10)? as usize,
                    scope: r.get(11)?,
                })
            } else {
                None
            };
            Ok(Bank {
                id: r.get(0)?,
                name: r.get(1)?,
                origin: r.get(2)?,
                stamp: r.get(3)?,
                count: r.get::<_, u32>(4)? as usize,
                link,
                auto: r.get(12)?,
                last_backup: r.get(13)?,
                job: r.get(14)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(list)
}
pub(super) fn bank(db: &Connection, uid: i64, id: i64) -> Result<Bank> {
    inventory(db, uid, Some(id))?.pop().ok_or_else(forbidden)
}

// 连同题目放入同一事务。保存快照只用于判断用户是否修改了题目，不含笔记或收藏。
pub(in crate::api) fn bind_copy(
    db: &Connection,
    id: i64,
    meta: &Value,
    source: &str,
    uid: i64,
    keep: bool,
) -> Result<()> {
    let rid = positive(meta["id"].as_i64())?;
    let rev = positive(meta["revision"].as_i64())?;
    let count = positive(meta["question_count"].as_i64())? as usize;
    let lineage = Lineage::read(meta, count)?;
    let data = rows(db, id)?;
    if data.len() < count || (!keep && data.len() != count) || uid <= 0 {
        return Err(changed());
    }
    let owner = if source == "cloud" { uid } else { 0 };
    let n=db.execute("INSERT INTO bank_links(bank_id,remote_id,source,uid,revision,scope,next_slot,item_count,
        content_stamp,original_name,original_desc,original_color)
        SELECT b.id,?2,?3,?4,?5,?6,?7,?8,s.stamp,b.name,b.description,b.color
        FROM available_banks b JOIN bank_stamps s ON b.id=s.bank_id WHERE b.id=?1
        ON CONFLICT(bank_id) DO UPDATE SET remote_id=excluded.remote_id,source=excluded.source,uid=excluded.uid,
        revision=excluded.revision,scope=excluded.scope,next_slot=excluded.next_slot,item_count=excluded.item_count,
        content_stamp=excluded.content_stamp,original_name=excluded.original_name,original_desc=excluded.original_desc,
        original_color=excluded.original_color",
        params![id,rid,source,owner,rev,lineage.scope,lineage.next as i64,count as i64])?;
    if n != 1 {
        return Err(changed());
    }
    if keep {
        db.execute(
            "DELETE FROM bank_link_items WHERE bank_id=?1 AND position>=0",
            [id],
        )?;
    } else {
        db.execute("DELETE FROM bank_link_items WHERE bank_id=?1", [id])?;
    }
    let mut stmt = db.prepare_cached(
        "INSERT INTO bank_link_items(qid,bank_id,slot,seed,position,snapshot)
         VALUES(?1,?2,?3,?4,?5,?6)",
    )?;
    for (pos, ((slot, seed), row)) in lineage.items.iter().zip(&data).enumerate() {
        if stmt.execute(params![
            row.id,
            id,
            *slot as i64,
            seed,
            pos as i64,
            row.snapshot()
        ])? != 1
        {
            return Err(changed());
        }
    }
    db.execute("INSERT OR IGNORE INTO study_dirty VALUES(?1)", [id])?;
    Ok(())
}

pub(in crate::api) fn plaza_source(db: &Connection, qid: i64) -> Result<(i64, i64, usize)> {
    let (rid,rev,pos,mark):(i64,i64,usize,String)=db.query_row(
        "SELECT b.remote_id,b.revision,i.position,i.snapshot FROM bank_link_items i JOIN bank_links b ON i.bank_id=b.bank_id
         JOIN available_banks a ON a.id=b.bank_id JOIN available_questions q ON i.qid=q.id AND q.bank_id=a.id
         WHERE i.qid=?1 AND a.source='plaza' AND b.source='plaza' AND i.position>=0",
        [qid],|r|Ok((r.get(0)?,r.get(1)?,r.get::<_, u32>(2)? as usize,r.get(3)?))).optional()?
        .ok_or_else(||ApiError::bad("只能纠错已关联的广场题目。"))?;
    let q = db::get_q(db, qid)?.ok_or_else(forbidden)?;
    let value = AiQuestion {
        qtype: q.qtype,
        stem: q.stem,
        passage: String::new(),
        options: q.options,
        answer: q.answer,
        explanation: q.explanation,
        chapter: q.chapter,
        knowledge: q.knowledge,
        difficulty: Some(q.difficulty),
        tags: q.tags,
        source: q.source,
    };
    if snapshot(&value) != mark {
        return Err(ApiError::conflict(
            "这道题已在本机编辑，请核对广场原题后再纠错。",
        ));
    }
    Ok((rid, rev, pos))
}

// 同一云题库的第一份副本沿用旧协议里的 ref；额外副本单独隔离，避免一次答题累计多次。
pub(in crate::api) fn prepare_refs(db: &Connection, bank: i64) -> rusqlite::Result<bool> {
    let Some((base, mut next)) = db
        .prepare_cached("SELECT scope,next_slot FROM bank_links WHERE bank_id=?1")?
        .query_row([bank], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?
    else {
        return Ok(false);
    };
    let mut scope = base.clone();
    let mut n = 0;
    let mut taken =
        db.prepare_cached("SELECT EXISTS(SELECT 1 FROM study_refs WHERE scope=?1 AND bank<>?2)")?;
    while taken.query_row(params![scope, bank], |r| r.get::<_, bool>(0))? {
        n += 1;
        scope = hash(format!("{base}/{n}"));
    }
    let mut query = db.prepare_cached(
        "SELECT q.id,q.fingerprint,i.slot,i.seed FROM questions q LEFT JOIN bank_link_items i
       ON i.qid=q.id AND i.bank_id=q.bank_id WHERE q.bank_id=?1 ORDER BY q.sort_index,q.id",
    )?;
    let mut rows = query.query([bank])?;
    db.execute("DELETE FROM study_refs WHERE bank=?1", [bank])?;
    let mut insert = db
        .prepare_cached("INSERT INTO study_refs(qid,bank,scope,ref,slot) VALUES(?1,?2,?3,?4,?5)")?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let (slot, canonical) = if let Some(slot) = row.get::<_, Option<i64>>(2)? {
            (slot, row.get::<_, String>(3)?)
        } else {
            // 尚未备份的本机新题按上传顺序预分配；删掉的旧槽位永远不再利用。
            let slot = next;
            next += 1;
            let fingerprint: String = row.get(1)?;
            (slot, hash(format!("{base}/{slot}/{fingerprint}")))
        };
        let key = if n == 0 {
            canonical
        } else {
            hash(format!("{scope}/{slot}/{canonical}"))
        };
        insert.execute(params![id, bank, scope, key, slot])?;
    }
    Ok(true)
}

pub(super) async fn catalog(st: &AppState, cfg: &cloud::CloudConfig, uid: i64) -> Result<Catalog> {
    let mut query = CatalogQuery::default();
    {
        let db = st.db.lock().unwrap();
        profiles::checked(&db, cfg)?;
        for b in inventory(&db, uid, None)? {
            if b.origin != "plaza" {
                continue;
            }
            if let Some(link) = &b.link {
                query.known.push(link.remote)
            } else if b.legacy() {
                query.legacy.push(b.mark(&db)?)
            }
        }
    }
    query.known.sort_unstable();
    query.known.dedup();
    query.legacy.sort_unstable();
    query.legacy.dedup();
    let mut args = serde_json::to_value(query)?;
    args["action"] = json!("catalog");
    serde_json::from_value(rpc(st, cfg, args).await?).map_err(|_| invalid())
}

pub(super) fn available<'a>(link: &Link, catalog: &'a Catalog) -> Option<&'a Edition> {
    let list = if link.source == "plaza" {
        &catalog.public
    } else {
        &catalog.private
    };
    list.iter().find(|e| e.remote_id == link.remote)
}

pub(super) async fn status(st: &AppState, cfg: &cloud::CloudConfig, uid: i64) -> Result<Value> {
    let catalog = catalog(st, cfg, uid).await?;
    let db = st.db.lock().unwrap();
    profiles::checked(&db, cfg)?;
    let mut banks = inventory(&db, uid, None)?;
    let mut updates = Vec::new();
    let mut matches = Vec::new();
    let mut known = HashSet::new();
    let mut unavailable = 0;
    for bank in &mut banks {
        if let Some(l) = bank.link.as_mut() {
            if !l.accessible(uid) {
                continue;
            }
            if l.source == "cloud" {
                known.insert(l.remote);
            }
            let Some(e) = available(l, &catalog) else {
                unavailable += 1;
                continue;
            };
            if e.revision > l.rev && e.content_revision <= l.rev {
                // 发布、撤回只改变可见性，内容没有变化时无需用户重复更新。
                db.execute(
                    "UPDATE bank_links SET revision=?1 WHERE bank_id=?2 AND revision=?3",
                    params![e.revision, bank.id, l.rev],
                )?;
                l.rev = e.revision;
            } else if e.content_revision > l.rev {
                updates.push(json!({"bank_id":bank.id,"name":bank.name,"source":l.source,"remote_id":l.remote,
                    "revision":l.rev,"latest":e.revision,"count":e.count,"updated_at":e.updated_at}));
            }
        } else if let Some((e, _)) = bank.matches(&db, &catalog)? {
            if bank.origin == "cloud" {
                known.insert(e.remote_id);
            }
            matches.push(json!({"bank_id":bank.id,"name":bank.name,"source":bank.origin,"remote_id":e.remote_id,
                "revision":e.revision,"count":bank.count}));
        } else if bank.link.is_none() && !matches!(bank.origin.as_str(), "cloud" | "plaza") {
            // 旧客户端手动上传的原库没有关联记录，名称和版本摘要都吻合才提示关联。
            if let Some(e) = catalog
                .private
                .iter()
                .find(|e| e.name == bank.name && e.count as usize == bank.count)
            {
                let mark = bank.mark(&db)?;
                if mark == e.current || mark == e.initial {
                    known.insert(e.remote_id);
                    matches.push(json!({"bank_id":bank.id,"name":bank.name,"source":"cloud","remote_id":e.remote_id,
                        "revision":e.revision,"count":bank.count}));
                }
            }
        }
    }
    let restore = catalog
        .private
        .iter()
        .filter(|e| !known.contains(&e.remote_id))
        .map(|e| {
            json!({"remote_id":e.remote_id,"name":e.name,"revision":e.revision,"count":e.count,
            "size":e.size,"updated_at":e.updated_at,"published":e.published})
        })
        .collect::<Vec<_>>();
    let backups = backup::list(&db, &banks, &catalog, uid)?;
    let retained = impact::summary(&db, uid, &banks)?;
    Ok(
        json!({"account_id":uid,"retained":retained,"updates":updates,"restore":restore,"unavailable":unavailable,"matches":matches,"backups":backups}),
    )
}

pub(super) async fn link(
    st: &AppState,
    cfg: &cloud::CloudConfig,
    id: i64,
    rid: i64,
    rev: i64,
) -> Result<Value> {
    let uid = profiles::checked(&st.db.lock().unwrap(), cfg)?;
    let catalog = catalog(st, cfg, uid).await?;
    let origin = bank(&st.db.lock().unwrap(), uid, id)?.origin;
    let source = if origin == "plaza" { "plaza" } else { "cloud" };
    let latest = fetch(st, cfg, rid, rev, source).await?;
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    profiles::checked(&tx, cfg)?;
    let bank = bank(&tx, uid, id)?;
    if bank.link.is_some() {
        return Err(changed());
    }
    if bank.origin != origin {
        return Err(changed());
    }
    let (edition, current) = if matches!(bank.origin.as_str(), "cloud" | "plaza") {
        bank.matches(&tx, &catalog)?.ok_or_else(changed)?
    } else {
        let mark = bank.mark(&tx)?;
        let e = catalog
            .private
            .iter()
            .find(|e| e.name == bank.name && (e.current == mark || e.initial == mark))
            .ok_or_else(changed)?;
        (e.clone(), mark == e.current)
    };
    if edition.remote_id != rid || edition.revision != rev {
        return Err(changed());
    }
    let mut meta =
        json!({"id":rid,"revision":edition.initial_revision,"question_count":bank.count});
    // 旧副本是首版时，其指纹就是原始学习编号。新副本需使用云端保留的原始编号。
    if current {
        let qs = cloud::parse_download_questions(&latest["bank"], rid)?;
        if content_mark(&qs) != edition.current {
            return Err(changed());
        }
        meta = latest["bank"].clone();
    } else {
        let data = rows(&tx, id)?.into_iter().map(|r| r.q).collect::<Vec<_>>();
        meta["lineage"] = json!(Lineage::first(&data));
    }
    bind_copy(&tx, id, &meta, source, uid, false)?;
    tx.commit()?;
    Ok(json!({"ok":true,"bank_id":id}))
}

pub(in crate::api) fn already_here(
    db: &Connection,
    uid: i64,
    rid: i64,
    name: &str,
    questions: &[AiQuestion],
) -> Result<Option<i64>> {
    let mark = content_mark(questions);
    for b in inventory(db, uid, None)? {
        if let Some(l) = &b.link {
            if l.source == "cloud" && l.owner == uid && l.remote == rid {
                return Ok(Some(b.id));
            }
        } else if b.origin != "plaza"
            && (b.name == name || b.job == format!("云题库：{name}"))
            && b.count == questions.len()
            && b.mark(db)? == mark
        {
            return Ok(Some(b.id));
        }
    }
    Ok(None)
}

pub(super) async fn restore(
    st: &AppState,
    cfg: &cloud::CloudConfig,
    rid: i64,
    rev: i64,
) -> Result<Value> {
    let v = fetch(st, cfg, rid, rev, "cloud").await?;
    let mut result = cloud::save_versioned(st, &v, rid, None, Some(cfg), true)?.0;
    if result["skipped"].is_null() {
        result["skipped"] = json!(false)
    }
    Ok(result)
}
