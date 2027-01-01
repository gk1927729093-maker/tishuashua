//! 离线迁移。只导出当前学习空间的可见资料，不复制数据库、身份凭据和分享标识。
//! 调用方在同一事务内完成预览或恢复与其他学习数据的映射，任何校验错误都应回滚整个事务。
use super::{media, profiles, ApiError};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

mod banks;
mod records;
pub(super) use records::{eligible_cards, validate_card, Card};
#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, ApiError>;

#[derive(Default, Serialize)]
struct Report {
    banks: BTreeMap<i64, i64>,
    questions: BTreeMap<i64, i64>,
    added_banks: usize,
    missing_banks: usize,
    missing_plaza: usize,
    matched: usize,
    skipped: usize,
    cards: usize,
    excluded_cards: usize,
    flags: usize,
    night: usize,
    images: usize,
    duplicates: usize,
    conflicts: usize,
}

fn check(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(ApiError::bad(
            "迁移文件含有不完整或相互矛盾的记录，请重新导出。",
        ))
    }
}

fn verify_space(db: &Connection, uid: i64) -> Result<()> {
    if uid < 0 || profiles::current(db)? != uid {
        return Err(ApiError::conflict(
            "当前学习空间已改变，请重新选择迁移文件。",
        ));
    }
    Ok(())
}

pub(super) fn collect(
    db: &Connection,
    uid: i64,
    media: bool,
    include_banks: bool,
) -> Result<Value> {
    verify_space(db, uid)?;
    let banks = banks::catalog(db, uid, include_banks)?;
    let refs = banks::index(&banks)?;
    let mut data = records::export(db, uid, media, &refs)?;
    data["banks"] = serde_json::to_value(banks)?;
    Ok(data)
}

pub(super) fn apply(db: &Connection, uid: i64, payload: &Value) -> Result<Value> {
    verify_space(db, uid)?;
    let data = records::Bundle::deserialize(payload)
        .map_err(|_| ApiError::bad("迁移文件格式无效，请重新导出。"))?;
    let refs = banks::index(&data.banks)?;
    let mut report = Report::default();
    banks::restore(db, uid, &data.banks, &mut report)?;
    records::restore(db, uid, &data, &refs, &mut report)?;
    Ok(serde_json::to_value(report)?)
}
