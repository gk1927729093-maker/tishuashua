use super::*;
use std::collections::VecDeque;

pub(in crate::api) fn init_server(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    // 只保存一条版本谱系，不额外保留旧版题目、答案或被删除的题库正文。
    tx.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS bank_releases(
      remote_id INTEGER PRIMARY KEY REFERENCES cloud_banks(id) ON DELETE CASCADE,
      lineage TEXT NOT NULL, current TEXT NOT NULL, initial TEXT NOT NULL,
      initial_revision INTEGER NOT NULL, content_revision INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS release_original ON bank_releases(initial);
    CREATE INDEX IF NOT EXISTS release_latest ON bank_releases(current);
    CREATE TRIGGER IF NOT EXISTS bank_release_changed AFTER UPDATE OF payload ON cloud_banks
    WHEN OLD.payload<>NEW.payload BEGIN
      UPDATE bank_releases SET current='',content_revision=NEW.revision WHERE remote_id=NEW.id;
    END;",
    )?;
    let ids=tx.prepare("SELECT id FROM cloud_banks WHERE account_id>0 AND id NOT IN (SELECT remote_id FROM bank_releases)")?
        .query_map([],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let (rev, payload, count): (i64, String, usize) = tx.query_row(
            "SELECT revision,payload,question_count FROM cloud_banks WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, u32>(2)? as usize)),
        )?;
        if let Ok(qs) = parse(&payload, count) {
            let lineage = Lineage::first(&qs);
            tx.execute(
                "INSERT INTO bank_releases VALUES(?1,?2,?3,?3,?4,?4)",
                params![
                    id,
                    serde_json::to_string(&lineage).expect("版本编号可序列化"),
                    content_mark(&qs),
                    rev
                ],
            )?;
        } else {
            eprintln!("已跳过无法校验的旧云题库 {id}，保留原始数据。");
        }
    }
    tx.commit()
}

fn parse(payload: &str, count: usize) -> Result<Vec<AiQuestion>> {
    let qs: Vec<AiQuestion> = serde_json::from_str(payload).map_err(|_| invalid())?;
    if qs.is_empty() || qs.len() != count || count > 20_000 {
        return Err(invalid());
    }
    Ok(qs)
}

// 审核通过只原位修订一道题。事务内保持原序号，重新计算内容摘要。
pub(in crate::api) fn refreshed(db: &Connection, id: i64) -> Result<()> {
    let (rev, count, payload, old): (i64, usize, String, Option<String>) = db.query_row(
        "SELECT b.revision,b.question_count,b.payload,r.lineage FROM cloud_banks b
         LEFT JOIN bank_releases r ON r.remote_id=b.id WHERE b.id=?1 AND b.account_id>0",
        [id],
        |r| {
            Ok((
                r.get(0)?,
                r.get::<_, u32>(1)? as usize,
                r.get(2)?,
                r.get(3)?,
            ))
        },
    )?;
    let qs = parse(&payload, count)?;
    let mark = content_mark(&qs);
    if let Some(old) = old {
        let path: Lineage = serde_json::from_str(&old)?;
        path.check(count)?;
        db.execute(
            "UPDATE bank_releases SET current=?2,content_revision=?3 WHERE remote_id=?1",
            params![id, mark, rev],
        )?;
    } else {
        db.execute(
            "INSERT INTO bank_releases VALUES(?1,?2,?3,?3,?4,?4)",
            params![id, serde_json::to_string(&Lineage::first(&qs))?, mark, rev],
        )?;
    }
    Ok(())
}

pub(in crate::api) struct Prior {
    path: Lineage,
    old: Vec<AiQuestion>,
}

pub(in crate::api) fn before_upload(
    db: &Connection,
    uid: i64,
    rid: Option<i64>,
    expected: Option<i64>,
    automatic: bool,
) -> Result<Option<Prior>> {
    if uid <= 0 {
        if automatic {
            return Err(forbidden());
        }
        return Ok(None);
    }
    let Some(id) = rid else { return Ok(None) };
    let (published,revision,payload,count,path):(bool,i64,String,usize,Option<String>)=db.query_row(
        "SELECT b.published_at IS NOT NULL,b.revision,b.payload,b.question_count,r.lineage
         FROM cloud_banks b LEFT JOIN bank_releases r ON r.remote_id=b.id WHERE b.id=?1 AND b.account_id=?2",
        params![id,uid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_, u32>(3)? as usize,r.get(4)?))).optional()?.ok_or_else(forbidden)?;
    if automatic && (published || expected != Some(revision)) {
        return Err(ApiError::conflict(
            "云端内容已更新或已发布，自动备份已暂停。",
        ));
    }
    let old = parse(&payload, count)?;
    let path: Lineage = match path {
        Some(p) => serde_json::from_str(&p)?,
        None => Lineage::first(&old),
    };
    path.check(count)?;
    Ok(Some(Prior { path, old }))
}

impl Prior {
    fn mapped(self, qs: &[AiQuestion], hints: Option<&[Option<usize>]>) -> Result<Lineage> {
        let mut path = self.path;
        let mut used = HashSet::new();
        let mut items = vec![None; qs.len()];
        // 本机有绑定信息时直接按原始序号匹配，题干与答案一起修改也能对应原题。
        if let Some(hints) = hints {
            if hints.len() != qs.len() {
                return Err(invalid());
            }
            let prev = path
                .items
                .iter()
                .map(|(s, k)| (*s, k))
                .collect::<HashMap<_, _>>();
            for (i, h) in hints.iter().enumerate() {
                if let Some(s) = h {
                    let key = prev.get(s).ok_or_else(changed)?;
                    if !used.insert(*s) {
                        return Err(invalid());
                    }
                    items[i] = Some((*s, (*key).clone()));
                }
            }
        } else {
            // 没有旧客户端的本机主键时先匹配完整题，再仅匹配两边都唯一的同题干。
            let mut exact: HashMap<String, VecDeque<usize>> = HashMap::new();
            for (i, q) in self.old.iter().enumerate() {
                exact.entry(fp(q)).or_default().push_back(i);
            }
            for (i, q) in qs.iter().enumerate() {
                if let Some(j) = exact.get_mut(&fp(q)).and_then(VecDeque::pop_front) {
                    items[i] = Some(path.items[j].clone());
                    used.insert(path.items[j].0);
                }
            }
            let mut stems = HashMap::new();
            let mut pending = HashMap::new();
            for (i, q) in self.old.iter().enumerate() {
                if !used.contains(&path.items[i].0) {
                    stems
                        .entry((&q.qtype, &q.stem))
                        .and_modify(|x| *x = None)
                        .or_insert(Some(i));
                }
            }
            for (i, q) in qs.iter().enumerate() {
                if items[i].is_none() {
                    pending
                        .entry((&q.qtype, &q.stem))
                        .and_modify(|x| *x = None)
                        .or_insert(Some(i));
                }
            }
            for (key, idx) in pending {
                if let (Some(i), Some(Some(j))) = (idx, stems.get(&key)) {
                    items[i] = Some(path.items[*j].clone());
                }
            }
        }
        path.items = items
            .into_iter()
            .enumerate()
            .map(|(i, item)| {
                item.unwrap_or_else(|| {
                    let s = path.next;
                    path.next += 1;
                    (s, hash(format!("{}/{}/{}", path.scope, s, fp(&qs[i]))))
                })
            })
            .collect();
        path.check(qs.len())?;
        Ok(path)
    }
}

pub(in crate::api) fn save_release(
    db: &Connection,
    id: i64,
    prior: Option<Prior>,
    payload: &str,
    hints: Option<&[Option<usize>]>,
    meta: &mut Value,
) -> Result<()> {
    let (rev, count): (i64, usize) = db.query_row(
        "SELECT revision,question_count FROM cloud_banks WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get::<_, u32>(1)? as usize)),
    )?;
    let qs = parse(payload, count)?;
    let path = match prior {
        Some(prev) => prev.mapped(&qs, hints)?,
        None => Lineage::first(&qs),
    };
    let mark = content_mark(&qs);
    db.execute("INSERT INTO bank_releases VALUES(?1,?2,?3,?3,?4,?4)
        ON CONFLICT(remote_id) DO UPDATE SET lineage=excluded.lineage,current=excluded.current,content_revision=excluded.content_revision",
        params![id,serde_json::to_string(&path)?,mark,rev])?;
    meta["revision"] = json!(rev);
    meta["lineage"] = json!(path);
    Ok(())
}

pub(in crate::api) fn augment(db: &Connection, id: i64, meta: &mut Value) -> Result<()> {
    let (rev,count,path):(i64,usize,Option<String>)=db.query_row(
        "SELECT b.revision,b.question_count,r.lineage FROM cloud_banks b LEFT JOIN bank_releases r ON r.remote_id=b.id WHERE b.id=?1",
        [id],|r|Ok((r.get(0)?,r.get::<_, u32>(1)? as usize,r.get(2)?)))?;
    meta["revision"] = json!(rev);
    if let Some(path) = path {
        let lineage: Lineage = serde_json::from_str(&path)?;
        lineage.check(count)?;
        meta["lineage"] = json!(lineage);
    }
    Ok(())
}

fn catalog(db: &Connection, uid: i64, query: CatalogQuery) -> Result<Catalog> {
    if query.known.len() > 6000
        || query.legacy.len() > 3000
        || query.known.iter().any(|i| *i <= 0)
        || query.legacy.iter().any(|k| !valid_tag(k, 64))
    {
        return Err(invalid());
    }
    let known = serde_json::to_string(&query.known)?;
    let legacy = serde_json::to_string(&query.legacy)?;
    let mut stmt=db.prepare_cached("SELECT b.id,b.name,b.question_count,b.size,b.revision,r.content_revision,
            r.initial_revision,r.current,r.initial,b.updated_at,b.published_at IS NOT NULL,b.account_id=?1
        FROM bank_releases r JOIN cloud_banks b ON r.remote_id=b.id
        WHERE r.current<>'' AND (b.account_id=?1 OR (b.account_id>0 AND b.published_at IS NOT NULL AND
          (b.id IN (SELECT value FROM json_each(?2)) OR r.current IN (SELECT value FROM json_each(?3))
            OR r.initial IN (SELECT value FROM json_each(?3)))))
        ORDER BY b.updated_at DESC,b.id DESC")?;
    let mut rows = stmt.query(params![uid, known, legacy])?;
    let mut result = Catalog::default();
    let known = query.known.into_iter().collect::<HashSet<_>>();
    let legacy = query.legacy.into_iter().collect::<HashSet<_>>();
    while let Some(r) = rows.next()? {
        let mut e = Edition {
            remote_id: r.get(0)?,
            name: r.get(1)?,
            count: r.get(2)?,
            size: r.get(3)?,
            revision: r.get(4)?,
            content_revision: r.get(5)?,
            initial_revision: r.get(6)?,
            current: r.get(7)?,
            initial: r.get(8)?,
            updated_at: r.get(9)?,
            published: r.get(10)?,
        };
        if r.get::<_, bool>(11)? {
            result.private.push(e.clone());
        }
        if e.published
            && (known.contains(&e.remote_id)
                || legacy.contains(&e.current)
                || legacy.contains(&e.initial))
        {
            // 仅返回当前登录者已经持有的旧版摘要。
            if !legacy.contains(&e.initial) {
                e.initial.clear();
            }
            result.public.push(e);
        }
    }
    Ok(result)
}

pub(in crate::api) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    accounts::limit(&headers, "bank-updates", 240)?;
    let db = st.db.lock().unwrap();
    manage::identity(&db, device)?;
    match body["action"].as_str() {
        Some("catalog") => {
            let q = serde_json::from_value(body).map_err(|_| invalid())?;
            Ok(Json(serde_json::to_value(catalog(&db, device.1, q)?)?))
        }
        Some("fetch") => {
            let id = positive(body["remote_id"].as_i64())?;
            let rev = positive(body["revision"].as_i64())?;
            let private = match body["source"].as_str() {
                Some("cloud") => true,
                Some("plaza") => false,
                _ => return Err(invalid()),
            };
            let (mut meta,payload,current):(Value,String,i64)=db.query_row(
                "SELECT id,name,description,color,question_count,size,created_at,updated_at,payload,revision
                 FROM cloud_banks WHERE id=?1 AND account_id>0 AND
                    ((?2 AND account_id=?3) OR (NOT ?2 AND published_at IS NOT NULL))",
                params![id,private,device.1],|r|Ok((cloud::cloud_bank_meta(r)?,r.get(8)?,r.get(9)?)))
                .optional()?.ok_or_else(forbidden)?;
            if current != rev {
                return Err(changed());
            }
            augment(&db, id, &mut meta)?;
            drop(db);
            cloud::with_questions(meta, payload)
        }
        _ => Err(invalid()),
    }
}
