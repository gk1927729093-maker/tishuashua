use super::*;

struct PriorItem {
    slot: usize,
    seed: String,
    position: i64,
    snapshot: String,
}
pub(super) struct Planned {
    pub(super) id: Option<i64>,
    pub(super) changed: bool,
    pub(super) missing: bool,
    pub(super) question: AiQuestion,
}

fn shorten(s: &str) -> String {
    let mut text = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if let Some((i, _)) = text.char_indices().nth(110) {
        text.truncate(i);
        text.push('…');
    }
    text
}
fn options(q: &AiQuestion) -> String {
    q.options
        .iter()
        .map(|o| format!("{} {}", o.key, o.text))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn example(i: usize, old: &AiQuestion, new: &AiQuestion) -> Value {
    let (name, a, b) = if old.answer != new.answer {
        ("答案", old.answer.clone(), new.answer.clone())
    } else if old.stem != new.stem {
        ("题干", old.stem.clone(), new.stem.clone())
    } else if options(old) != options(new) {
        ("选项", options(old), options(new))
    } else if old.explanation != new.explanation {
        ("解析", old.explanation.clone(), new.explanation.clone())
    } else if old.qtype != new.qtype {
        ("题型", old.qtype.clone(), new.qtype.clone())
    } else if old.chapter != new.chapter {
        ("章节", old.chapter.clone(), new.chapter.clone())
    } else if old.knowledge != new.knowledge {
        ("考点", old.knowledge.clone(), new.knowledge.clone())
    } else if old.difficulty != new.difficulty {
        (
            "难度",
            old.difficulty.unwrap_or(3).to_string(),
            new.difficulty.unwrap_or(3).to_string(),
        )
    } else if old.tags != new.tags {
        ("标签", old.tags.clone(), new.tags.clone())
    } else {
        ("来源", old.source.clone(), new.source.clone())
    };
    json!({"index":i+1,"stem":shorten(&new.stem),"before":format!("{name} {}",shorten(&a)),"after":format!("{name} {}",shorten(&b))})
}

fn validate(qs: Vec<AiQuestion>, source: &str, name: &str) -> Result<Vec<AiQuestion>> {
    qs.into_iter()
        .enumerate()
        .map(|(i, q)| {
            let r = crate::import::finalize_ai_row(i + 1, &q);
            if r.status == "error" {
                return Err(ApiError::bad(format!(
                    "服务器上的第 {} 题有问题：{}",
                    i + 1,
                    r.errors.join("；")
                )));
            }
            let label = if source == "plaza" {
                "广场题库"
            } else {
                "云题库"
            };
            let origin = if q.source.is_empty() {
                format!("{label} {name}")
            } else {
                r.source
            };
            Ok(AiQuestion {
                qtype: r.qtype,
                stem: r.stem,
                options: r.options,
                answer: r.answer,
                explanation: r.explanation,
                chapter: r.chapter,
                knowledge: r.knowledge,
                difficulty: Some(r.difficulty),
                tags: r.tags,
                source: origin,
                passage: String::new(),
            })
        })
        .collect()
}

pub(super) async fn change(
    st: &AppState,
    cfg: &cloud::CloudConfig,
    id: i64,
    rev: i64,
    apply: bool,
    cache: &impact::Cache,
    preview: Option<&str>,
) -> Result<Value> {
    let (uid, original, stamp) = {
        let db = st.db.lock().unwrap();
        let uid = profiles::checked(&db, cfg)?;
        let b = local::bank(&db, uid, id)?;
        impact::hidden(&db, id)?;
        let link = b.link.filter(|l| l.accessible(uid)).ok_or_else(forbidden)?;
        if rev <= link.rev {
            return Err(changed());
        }
        (uid, link, b.stamp)
    };
    let result = fetch(st, cfg, original.remote, rev, &original.source).await?;
    let meta = &result["bank"];
    let name = meta["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(invalid)?;
    let qs = validate(
        cloud::parse_download_questions(meta, original.remote)?,
        &original.source,
        name,
    )?;
    let path = Lineage::read(meta, qs.len())?;
    if path.scope != original.scope {
        return Err(ApiError::conflict("题库来源已经变化，已保留本机原版。"));
    }
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    profiles::checked(&tx, cfg)?;
    let b = local::bank(&tx, uid, id)?;
    let link = b
        .link
        .as_ref()
        .filter(|l| l.accessible(uid))
        .ok_or_else(forbidden)?;
    if b.stamp != stamp
        || original.rev != link.rev
        || original.remote != link.remote
        || original.source != link.source
        || link.scope != path.scope
    {
        return Err(changed());
    }
    impact::hidden(&tx, id)?;
    let scope = impact::Scope::new(uid, cfg, &b, rev)?;
    if let (true, Some(token)) = (apply, preview) {
        cache.check(&tx, &scope, token, None)?;
    }
    let next_slot = tx.query_row(
        "SELECT next_slot FROM bank_links WHERE bank_id=?1",
        [id],
        |r| r.get::<_, u32>(0),
    )? as usize;
    let rows = local::rows(&tx, id)?;
    let mut prior = tx
        .prepare_cached(
            "SELECT qid,slot,seed,position,snapshot FROM bank_link_items WHERE bank_id=?1",
        )?
        .query_map([id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                PriorItem {
                    slot: r.get::<_, u32>(1)? as usize,
                    seed: r.get(2)?,
                    position: r.get(3)?,
                    snapshot: r.get(4)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let mut conflicts = link
        .count
        .saturating_sub(prior.values().filter(|p| p.position >= 0).count());
    let mut missing = conflicts;
    let mut conflicts_by_id = HashSet::new();
    let mut old = HashMap::new();
    let mut retained = Vec::new();
    let slots = path.items.iter().map(|(s, _)| *s).collect::<HashSet<_>>();
    for row in &rows {
        if let Some(p) = prior.remove(&row.id) {
            if p.position >= 0 && row.snapshot() != p.snapshot {
                conflicts_by_id.insert(row.id);
                conflicts += 1
            }
            if slots.contains(&p.slot) {
                old.insert(p.slot, (row, p.seed));
            } else {
                retained.push(row.id)
            }
        } else {
            // 本机新增、移动过的题目需要先由用户处理，避免本地版本被标为已备份。
            conflicts_by_id.insert(row.id);
            conflicts += 1;
        }
    }
    conflicts += prior.len();
    missing += prior.len();
    let pending_exam = tx.query_row(
        "SELECT EXISTS(
        SELECT 1 FROM exams WHERE status='ongoing' AND bank_id IN (0,?1) UNION ALL
        SELECT 1 FROM study_saved_exams WHERE status='ongoing' AND bank_id IN (0,?1))",
        [id],
        |r| r.get::<_, bool>(0),
    )?;
    let custom=tx.query_row("SELECT b.name<>l.original_name OR b.description<>l.original_desc OR b.color<>l.original_color
       FROM banks b JOIN bank_links l ON b.id=l.bank_id WHERE b.id=?1",[id],|r|r.get::<_,bool>(0))?;
    let reason = if conflicts > 0 {
        Some("本机有编辑、新增或删除的题目。已保留本机内容，可另行下载新版对照。")
    } else if pending_exam {
        Some("此题库还有未交卷的考试。请先结束考试，再更新题库。")
    } else if custom && link.source == "cloud" {
        Some("本机修改过题库信息，请先核对云端和本机版本。")
    } else {
        None
    };
    let mut examples = Vec::new();
    let mut plan = Vec::with_capacity(qs.len());
    let mut added = 0;
    let mut edited = 0;
    for (i, (q, (slot, seed))) in qs.into_iter().zip(&path.items).enumerate() {
        if let Some((row, known)) = old.remove(slot) {
            if &known != seed {
                return Err(invalid());
            }
            let mut next = q;
            // 部分老客户端会在空来源上填入标签，不把这种差异视作更正。
            if meta["questions"][i]["source"]
                .as_str()
                .unwrap_or("")
                .is_empty()
            {
                next.source = row.q.source.clone();
            }
            let different = row.snapshot() != local::snapshot(&next);
            if different {
                edited += 1;
                if examples.len() < 4 {
                    examples.push(example(i, &row.q, &next));
                }
            }
            plan.push(Planned {
                id: Some(row.id),
                changed: different,
                missing: false,
                question: next,
            });
        } else {
            added += 1;
            let lost = missing > 0 && *slot < next_slot;
            missing -= usize::from(lost);
            plan.push(Planned {
                id: None,
                missing: lost,
                changed: true,
                question: q,
            });
        }
    }
    let mut report = json!({"ok":true,"bank_id":id,"name":b.name,"revision":rev,"changed":edited,"added":added,
        "retained":retained.len(),"conflicts":conflicts,"unchanged":plan.len()-added-edited,"blocked":reason,"examples":examples});
    if !apply {
        drop(old);
        report["impact"] = cache.save(&tx, scope, rows, plan, &conflicts_by_id, missing)?;
        return Ok(report);
    }
    if let Some(reason) = reason {
        return Err(ApiError::conflict(reason));
    }
    // 已存在的题目只更新内容和顺序，主键、学习记录、错题、笔记、收藏和原导入批次均不变。
    write(&tx, id, &plan, &retained)?;
    if !custom {
        let description = meta["description"].as_str().unwrap_or("");
        let color = meta["color"].as_str().unwrap_or("blue");
        let unique = !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM available_banks WHERE id<>?1 AND name=?2)",
            params![id, name],
            |r| r.get::<_, bool>(0),
        )?;
        let title = if unique { name } else { &b.name };
        if tx.execute("UPDATE banks SET name=?1,description=?2,color=?3,updated_at=datetime('now','localtime') WHERE id=?4",
            params![title,description,color,id])?!=1{return Err(changed())}
    }
    local::bind_copy(&tx, id, meta, &link.source, uid, true)?;
    if !retained.is_empty() {
        tx.execute("UPDATE bank_auto SET paused=1 WHERE bank_id=?1", [id])?;
    }
    profiles::prepare(&tx)?;
    tx.commit()?;
    Ok(report)
}

fn write(db: &Connection, bank: i64, plan: &[Planned], retained: &[i64]) -> Result<()> {
    let mut edit = db.prepare_cached(
        "UPDATE questions SET qtype=?1,stem=?2,options=?3,answer=?4,explanation=?5,
        chapter=?6,knowledge=?7,difficulty=?8,tags=?9,source=?10,fingerprint=?11,sort_index=?12
        WHERE bank_id=?13 AND id=?14",
    )?;
    let mut add = db.prepare_cached(
        "INSERT INTO questions(qtype,stem,options,answer,explanation,chapter,knowledge,
        difficulty,tags,source,fingerprint,sort_index,bank_id,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,datetime('now','localtime'))",
    )?;
    let mut order =
        db.prepare_cached("UPDATE questions SET sort_index=?1 WHERE bank_id=?2 AND id=?3")?;
    for (pos, p) in plan.iter().enumerate() {
        let pos = pos as i64;
        let q = &p.question;
        let n = match p.id {
            Some(id) if !p.changed => order.execute(params![pos, bank, id])?,
            Some(id) => edit.execute(params![
                q.qtype,
                q.stem,
                serde_json::to_string(&q.options)?,
                q.answer,
                q.explanation,
                q.chapter,
                q.knowledge,
                q.difficulty,
                q.tags,
                q.source,
                fp(q),
                pos,
                bank,
                id
            ])?,
            None => add.execute(params![
                q.qtype,
                q.stem,
                serde_json::to_string(&q.options)?,
                q.answer,
                q.explanation,
                q.chapter,
                q.knowledge,
                q.difficulty,
                q.tags,
                q.source,
                fp(q),
                pos,
                bank
            ])?,
        };
        if n != 1 {
            return Err(ApiError::internal("题目写入失败，已回滚本次更新。"));
        }
    }
    let mut retire =
        db.prepare_cached("UPDATE bank_link_items SET position=CASE WHEN position>=0 THEN -2-position ELSE position END
          WHERE bank_id=?1 AND qid=?2")?;
    for (i, id) in retained.iter().enumerate() {
        if order.execute(params![(plan.len() + i) as i64, bank, id])? != 1
            || retire.execute(params![bank, id])? != 1
        {
            return Err(changed());
        }
    }
    Ok(())
}
