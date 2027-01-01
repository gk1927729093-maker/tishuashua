use super::*;
use serde_json::json;

fn memory(uid: i64) -> Connection {
    let db = crate::db::open(":memory:");
    profiles::switch(&db, uid).unwrap();
    db
}
fn sample() -> Connection {
    let db = memory(7);
    db.execute_batch("
        INSERT INTO banks(id,name,source,created_at,updated_at) VALUES
            (1,'本地题库','import',datetime(),datetime()),
            (2,'广场私有标题','plaza',datetime(),datetime()),
            (3,'回收站内容','manual',datetime(),datetime());
        INSERT INTO questions(id,bank_id,qtype,stem,answer,explanation,created_at) VALUES
            (1,1,'fill','重复题','答案','第一份',datetime()),
            (2,1,'fill','重复题','答案','第二份',datetime()),
            (3,2,'fill','广场原文','广场答案','广场解析',datetime()),
            (4,3,'fill','回收站题目','答案','解析',datetime());
        INSERT INTO local_trash VALUES(7,3,datetime());
        INSERT INTO study_cards(uid,kind,front,back,hint,peer,due,marks) VALUES
            (7,'points','自己创建的卡片','要点一'||char(10)||'要点二','提示',NULL,NULL,'[true,false]'),
            (7,'pair','区分相似考点','辨析','',2,'2026-12-31','null'),
            (7,'question','广场原文','广场答案','',NULL,NULL,'null'),
            (8,'note','其他账号的卡片','其他人的笔记','',NULL,NULL,'null');
        INSERT INTO review_flags VALUES(7,2,'2026-12-30 23:10:11'),(8,1,datetime()),(7,4,datetime());
        INSERT INTO night_review VALUES(7,2,'2026-12-30',3,0,'2026-12-30'),
            (7,2,'2026-12-31',1,NULL,NULL),(8,1,'2026-12-31',1,NULL,NULL);
        INSERT INTO study_photos VALUES(1,X'FFD8FF01FFD9'),(2,X'FFD8FF02FFD9');
        INSERT INTO study_media VALUES(1,7,'source',1),(2,7,'source',1),(2,8,'stem',2),(3,7,'stem',2);
    ").unwrap();
    db
}
fn restore(db: &Connection, v: &Value) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let result = apply(&tx, 7, v)?;
    tx.commit()?;
    Ok(result)
}
fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

#[test]
fn local_round_trip_is_private_and_idempotent() {
    let src = sample();
    let package = collect(&src, 7, true, true).unwrap();
    let text = package.to_string();
    assert!(!text.contains("广场") && !text.contains("回收站") && !text.contains("其他账号"));
    assert_eq!(package["banks"].as_array().unwrap().len(), 2);
    assert_eq!(package["photos"].as_array().unwrap().len(), 1);
    assert_eq!(package["images"].as_array().unwrap().len(), 2);
    assert_eq!(package["excluded_cards"], 1);
    let dst = memory(7);
    dst.execute_batch("INSERT INTO banks(id,name,created_at,updated_at) VALUES(20,'其他',datetime(),datetime());
        INSERT INTO questions(id,bank_id,qtype,stem,answer,created_at) VALUES(40,20,'fill','其他','乙',datetime());").unwrap();
    let r = restore(&dst, &package).unwrap();
    assert_eq!(r["banks"], json!({"1":21}));
    assert_eq!(r["questions"], json!({"1":41,"2":42}));
    assert_eq!(r["matched"], 2);
    assert_eq!(r["missing_plaza"], 1);
    assert_eq!(r["skipped"], 1);
    assert_eq!(r["cards"], 2);
    assert_eq!(r["flags"], 1);
    assert_eq!(r["night"], 2);
    assert_eq!(r["images"], 2);
    assert_eq!(count(&dst, "study_photos"), 1);
    let peer: i64 = dst
        .query_row("SELECT peer FROM study_cards WHERE kind='pair'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(peer, 42);
    let again = restore(&dst, &package).unwrap();
    for k in [
        "added_banks",
        "flags",
        "night",
        "cards",
        "images",
        "conflicts",
    ] {
        assert_eq!(again[k], 0);
    }
    assert_eq!(again["duplicates"], 7);
    assert_eq!(count(&dst, "study_cards"), 2);
    assert_eq!(count(&dst, "banks"), 2);
}

#[test]
fn mapping_only_handles_reordered_duplicates_and_keeps_local_changes() {
    let package = collect(&sample(), 7, false, false).unwrap();
    assert!(!package.to_string().contains("重复题"));
    assert_eq!(package["photos"], json!([]));
    let dst = memory(7);
    dst.execute_batch("INSERT INTO banks(id,name,source,created_at,updated_at) VALUES(6,'其他名字','manual',datetime(),datetime());
        INSERT INTO questions(id,bank_id,qtype,stem,answer,explanation,created_at) VALUES
            (70,6,'fill','重复题','答案','第二份',datetime()),(71,6,'fill','重复题','答案','第一份',datetime());
        INSERT INTO review_flags VALUES(7,70,'2026-12-31 00:00:00');").unwrap();
    let report = restore(&dst, &package).unwrap();
    assert_eq!(report["questions"], json!({"1":71,"2":70}));
    assert_eq!(report["conflicts"], 1);
    assert_eq!(report["flags"], 0);
    let at: String = dst
        .query_row("SELECT at FROM review_flags", [], |r| r.get(0))
        .unwrap();
    assert_eq!(at, "2026-12-31 00:00:00");
}

#[test]
fn invalid_payload_and_switched_account_leave_no_partial_restore() {
    let src = sample();
    let mut package = collect(&src, 7, true, true).unwrap();
    let dst = memory(7);
    package["photos"][0] = json!("损坏的图片");
    assert!(restore(&dst, &package).is_err());
    for k in [
        "banks",
        "questions",
        "study_cards",
        "review_flags",
        "night_review",
        "study_photos",
    ] {
        assert_eq!(count(&dst, k), 0);
    }
    let mut package = collect(&src, 7, false, true).unwrap();
    package["banks"][0]["content"]["rows"][0]["answer"] = json!("篡改的答案");
    assert!(restore(&dst, &package).is_err());
    profiles::switch(&src, 8).unwrap();
    assert!(collect(&src, 7, true, true).is_err());
    assert!(apply(&src, 7, &package).is_err());
}

#[test]
fn plaza_only_matches_after_download_and_never_enters_the_guest_space() {
    let src = sample();
    src.execute("INSERT INTO review_flags VALUES(7,3,datetime())", [])
        .unwrap();
    let package = collect(&src, 7, false, false).unwrap();
    let dst = memory(7);
    let waiting = restore(&dst, &package).unwrap();
    assert_eq!(waiting["missing_plaza"], 1);
    assert_eq!(count(&dst, "banks"), 0);
    dst.execute_batch("INSERT INTO banks(id,name,source,created_at,updated_at) VALUES(24,'重新下载','plaza',datetime(),datetime());
        INSERT INTO questions(id,bank_id,qtype,stem,answer,explanation,created_at) VALUES
            (81,24,'fill','广场原文','广场答案','广场解析',datetime());").unwrap();
    let restored = restore(&dst, &package).unwrap();
    assert_eq!(restored["missing_plaza"], 0);
    assert_eq!(restored["questions"]["3"], 81);
    assert_eq!(restored["flags"], 1);
    profiles::switch(&dst, 0).unwrap();
    let guest = collect(&dst, 0, true, true).unwrap();
    assert_eq!(guest["banks"], json!([]));
    assert_eq!(guest["cards"], json!([]));
    assert_eq!(guest["flags"], json!([]));
}

#[test]
fn same_name_copies_are_matched_by_their_own_content() {
    let src = memory(7);
    let dst = memory(7);
    for db in [&src, &dst] {
        db.execute_batch("INSERT INTO banks(id,name,created_at,updated_at) VALUES
            (1,'同一课程',datetime(),datetime()),(2,'同一课程',datetime(),datetime());
            INSERT INTO questions(id,bank_id,qtype,stem,answer,chapter,created_at) VALUES
            (1,1,'fill','重复题','答案','第一章',datetime()),(2,2,'fill','重复题','答案','第二章',datetime());").unwrap();
    }
    dst.execute("UPDATE questions SET bank_id=3-bank_id", [])
        .unwrap();
    let v = collect(&src, 7, false, true).unwrap();
    let restored = restore(&dst, &v).unwrap();
    assert_eq!(restored["banks"], json!({"1":2,"2":1}));
    assert_eq!(restored["questions"], json!({"1":1,"2":2}));
    assert_eq!(restored["added_banks"], 0);
}

#[test]
fn invalid_or_oversized_media_can_be_excluded() {
    let src = sample();
    src.execute(
        "UPDATE study_photos SET jpeg=zeroblob(2100001) WHERE id=1",
        [],
    )
    .unwrap();
    assert!(collect(&src, 7, true, true).is_err());
    let v = collect(&src, 7, false, true).unwrap();
    assert_eq!(v["images"], json!([]));
    assert_eq!(v["photos"], json!([]));
}

#[test]
fn ambiguous_empty_bank_never_creates_another_copy() {
    let src = memory(7);
    let dst = memory(7);
    let add =
        "INSERT INTO banks(name,created_at,updated_at) VALUES('同名空题库',datetime(),datetime())";
    src.execute(add, []).unwrap();
    dst.execute(add, []).unwrap();
    dst.execute(add, []).unwrap();
    let pkg = collect(&src, 7, false, true).unwrap();
    for _ in 0..2 {
        let report = restore(&dst, &pkg).unwrap();
        assert_eq!(report["added_banks"], 0);
        assert_eq!(report["conflicts"], 1);
    }
    assert_eq!(count(&dst, "banks"), 2);
}

#[test]
fn trashed_questions_are_not_recreated_or_exported_through_a_snapshot() {
    let src = sample();
    src.execute_batch(
        "INSERT INTO question_trash VALUES(7,2,datetime());
        INSERT INTO local_trash VALUES(7,2,datetime());",
    )
    .unwrap();
    let v = collect(&src, 7, true, true).unwrap();
    assert!(!v.to_string().contains("第二份"));
    assert!(!v.to_string().contains("广场"));
    assert_eq!(v["cards"].as_array().unwrap().len(), 1);
    assert_eq!(v["images"].as_array().unwrap().len(), 1);
    assert_eq!(v["flags"], json!([]));
    assert_eq!(v["night"], json!([]));
}
