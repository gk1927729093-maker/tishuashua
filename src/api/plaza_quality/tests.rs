use super::*;
use crate::api::{devices, plaza_search};

fn db() -> Connection {
    let db = crate::db::open(":memory:");
    devices::init(&db).unwrap();
    init(&db).unwrap();
    db.execute_batch(r#"
    INSERT INTO cloud_accounts(id,username,name_key,password_hash,created)
    VALUES (1,'合成发布人','publisher','',1),(2,'合成甲','a','',1),(3,'合成乙','b','',1);
    INSERT INTO cloud_devices(id,account_id,token_hash,platform,issued)
    VALUES (11,1,randomblob(32),'android',unixepoch()),(12,2,randomblob(32),'android',unixepoch()),
           (13,3,randomblob(32),'android',unixepoch()),(14,2,randomblob(32),'android',unixepoch());
    WITH RECURSIVE x(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM x WHERE n<27)
    INSERT INTO cloud_banks(id,name,payload,question_count,account_id,published_at,revision,created_at,updated_at)
        SELECT n,'中国近现代史纲要 '||n,'[{"qtype":"judge","answer":"非公开搜索值","chapter":"辛亥革命"}]',1,
        1,CASE WHEN n<27 THEN '2026' END,1,'',datetime('now','localtime') FROM x;"#).unwrap();
    plaza_search::init(&db).unwrap();
    db
}
fn submit(db: &Connection, user: i64, cmd: Value) -> Value {
    execute(db, Device(user + 10, user), parse(&cmd).unwrap()).unwrap()
}
fn listing(db: &Connection, user: i64, scope: &str) -> Value {
    plaza_search::scoped(db, "", 1, "", 0, Some((user, scope))).unwrap()
}

#[test]
fn edits_one_vote_per_account_and_protects_feedback() {
    let db = db();
    let rate = |v| json!({"action":"rate","remote_id":1,"revision":1,"rating":v});
    submit(&db, 2, rate(2));
    execute(&db, Device(14, 2), parse(&rate(5)).unwrap()).unwrap();
    let other = submit(&db, 3, rate(4));
    assert_eq!(other["quality"]["votes"], 2);
    assert_eq!(other["quality"]["average"], 4.5);
    assert_eq!(other["quality"]["rating"], 4);
    submit(
        &db,
        2,
        json!({"action":"favorite","remote_id":1,"revision":1,"enabled":true}),
    );
    for msg in ["第一次说明", "仅交管理员查看"] {
        submit(
            &db,
            2,
            json!({"action":"feedback","remote_id":1,"revision":1,"category":"format","message":msg}),
        );
    }
    let me = entry(&db, 2, 1, 1).unwrap();
    assert_eq!(me["feedback"]["message"], "仅交管理员查看");
    assert_eq!(me["rating"], 5);
    assert_eq!(me["favorite"], true);
    let other = entry(&db, 3, 1, 1).unwrap();
    assert_eq!(other["feedback"], Value::Null);
    assert_eq!(other["favorite"], false);
    assert_eq!(listing(&db, 3, "favorites")["total"], 0);
    assert!(!other.to_string().contains("合成"));
    #[cfg(feature = "web-admin")]
    {
        let stats = report(&db, 1, 1).unwrap();
        assert_eq!(stats["feedback"], 1);
        assert_eq!(stats["comments"][0]["message"], "仅交管理员查看");
        assert!(!stats.to_string().contains("合成甲"));
        assert!(stats["comments"][0].get("uid").is_none());
    }
}
#[test]
fn paging_prunes_withdrawn_and_keeps_legacy_responses() {
    let db = db();
    let old = plaza_search::filtered(&db, "", 1, "", 0).unwrap();
    assert_eq!(old["banks"].as_array().unwrap().len(), 20);
    assert!(old["banks"][0].get("quality").is_none() && old.get("quality").is_none());
    for id in 1..=24 {
        submit(
            &db,
            2,
            json!({"action":"favorite","remote_id":id,"revision":1,"enabled":true}),
        );
    }
    let second =
        plaza_search::scoped(&db, "近代史 辛亥", 2, "judge", 7, Some((2, "favorites"))).unwrap();
    assert_eq!(second["total"], 24);
    assert_eq!(second["banks"][3]["id"], 1);
    assert_eq!(
        plaza_search::scoped(&db, "", 1, "fill", 0, Some((2, "favorites"))).unwrap()["total"],
        0
    );
    db.execute_batch(
        "UPDATE cloud_banks SET published_at=NULL,revision=2,name='私人新标题' WHERE id=1;",
    )
    .unwrap();
    let removed = listing(&db, 2, "favorites");
    assert_eq!(removed["total"], 23);
    assert_eq!(removed["quality"]["unavailable"], 1);
    assert!(!removed.to_string().contains("私人新标题"));
    assert_eq!(
        submit(&db, 3, json!({"action":"clear_unavailable"}))["cleared"],
        0
    );
    assert_eq!(
        submit(&db, 2, json!({"action":"clear_unavailable"}))["cleared"],
        1
    );
    assert_eq!(listing(&db, 2, "favorites")["total"], 23);
}
#[test]
fn subscriptions_survive_republish_but_never_disclose_private_content() {
    let db = db();
    let subscribe =
        |rev, flag| json!({"action":"subscribe","remote_id":1,"revision":rev,"enabled":flag});
    let seen = |rev| json!({"action":"seen","remote_id":1,"revision":rev});
    submit(&db, 2, subscribe(1, true));
    assert_eq!(listing(&db, 2, "subscriptions")["total"], 1);
    assert_eq!(listing(&db, 2, "updates")["total"], 0);
    db.execute_batch(
        "UPDATE cloud_banks SET revision=2,published_at=NULL,name='私有的名称' WHERE id=1",
    )
    .unwrap();
    assert_eq!(listing(&db, 2, "subscriptions")["total"], 0);
    assert_eq!(listing(&db, 2, "all")["quality"]["updates"], 0);
    assert!(execute(&db, Device(12, 2), parse(&subscribe(2, true)).unwrap()).is_err());
    db.execute_batch(
        "UPDATE cloud_banks SET revision=3,published_at='2026',name='修订版' WHERE id=1",
    )
    .unwrap();
    plaza_search::index(&db, 1).unwrap();
    submit(&db, 2, subscribe(3, true));
    assert_eq!(listing(&db, 2, "updates")["total"], 1);
    assert_eq!(listing(&db, 3, "updates")["total"], 0);
    assert!(execute(&db, Device(12, 2), parse(&seen(1)).unwrap()).is_err());
    assert_eq!(
        listing(&db, 2, "updates")["banks"][0]["quality"]["updated"],
        true
    );
    submit(&db, 2, seen(3));
    assert_eq!(listing(&db, 2, "updates")["total"], 0);
    submit(&db, 2, subscribe(3, false));
    assert_eq!(listing(&db, 2, "subscriptions")["total"], 0);
    assert!(execute(&db, Device(12, 2), parse(&seen(3)).unwrap()).is_err());
}
#[test]
fn validates_fields_and_rechecks_session() {
    let db = db();
    for raw in [
        json!({"action":"rate","remote_id":1,"revision":1,"rating":6}),
        json!({"action":"rate","remote_id":1,"revision":1,"rating":0}),
        json!({"action":"rate","remote_id":1,"revision":1,"rating":5,"uid":1}),
        json!({"action":"favorite","remote_id":1,"revision":1,"enabled":true,"note":"不可提交"}),
        json!({"action":"feedback","remote_id":1,"revision":1,"category":"other","message":"  "}),
        json!({"action":"feedback","remote_id":1,"revision":1,"category":"other","message":"啊".repeat(301)}),
        json!({"action":"clear_unavailable","uid":1}),
    ] {
        assert!(parse(&raw).is_err(), "{raw:?}");
    }
    let body = json!({"action":"rate","remote_id":2,"revision":1,"rating":4});
    for device in [Device(14, 0), Device(12, 3), Device(19, 3)] {
        assert!(execute(&db, device, parse(&body).unwrap()).is_err());
    }
    submit(&db, 2, body);
    db.execute("DELETE FROM cloud_accounts WHERE id=2", [])
        .unwrap();
    assert_eq!(entry(&db, 3, 2, 1).unwrap()["votes"], 0);
}

#[test]
fn matches_local_public_copies_without_sending_local_ids() {
    let db = crate::db::open(":memory:");
    db.execute_batch(
        "INSERT INTO banks(id,name,source,created_at,updated_at) VALUES
        (1,'本机广场副本','plaza','',''),(2,'私有','cloud','',''),(3,'回收站','plaza','','');
        INSERT INTO bank_links(bank_id,remote_id,source,uid,revision,scope,next_slot,item_count,
          content_stamp,original_name,original_desc,original_color)
        VALUES(1,11,'plaza',0,2,'',1,1,0,'','',''),(2,12,'cloud',7,2,'',1,1,0,'','',''),
          (3,13,'plaza',0,2,'',1,1,0,'','','');
        INSERT INTO local_trash(uid,bank,removed) VALUES(7,3,'');",
    )
    .unwrap();
    let mut data = json!({"quality":{"scope":"updates"},"banks":[
        {"id":11,"quality":{"revision":3}},
        {"id":12,"quality":{"revision":5}},
        {"id":13,"quality":{"revision":5}},
        {"id":11,"quality":{"revision":2}}
    ]});
    link_updates(&db, &mut data).unwrap();
    assert!(data["banks"][0]["update_bank"].is_null());
    db.execute("UPDATE study_current SET uid=7", []).unwrap();
    link_updates(&db, &mut data).unwrap();
    assert_eq!(data["banks"][0]["update_bank"], 1);
    for i in 1..4 {
        assert!(data["banks"][i]["update_bank"].is_null());
    }
    assert!(!data.to_string().contains("私有"));
    let mut legacy = json!({"banks":[{"id":11}]});
    link_updates(&db, &mut legacy).unwrap();
    assert_eq!(legacy, json!({"banks":[{"id":11}]}));
}

#[tokio::test]
async fn public_endpoint_rechecks_visibility_and_session() {
    use std::sync::{Arc, Mutex};
    let st = AppState {
        db: Arc::new(Mutex::new(db())),
        cloud_token: None,
    };
    let body = json!({"action":"favorite","remote_id":1,"revision":1,"enabled":true});
    let result = remote(
        State(st.clone()),
        Extension(Device(12, 2)),
        HeaderMap::new(),
        Json(body.clone()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(result["quality"]["favorite"], true);
    assert_eq!(result["summary"]["favorites"], 1);
    let find = |scope: &str, device| {
        cloud::public_list(
            State(st.clone()),
            Extension(device),
            HeaderMap::new(),
            axum::extract::Query(serde_json::from_value(json!({"scope":scope})).unwrap()),
        )
    };
    let result = find("favorites", Device(14, 2)).await.unwrap().0;
    assert_eq!(result["banks"][0]["quality"]["favorite"], true);
    assert_eq!(
        find("favorites", Device(13, 3)).await.unwrap().0["total"],
        0
    );
    assert!(find("invalid", Device(12, 2)).await.is_err());
    assert!(find("all", Device(12, 0)).await.is_err());
    st.db
        .lock()
        .unwrap()
        .execute("UPDATE cloud_banks SET published_at=NULL WHERE id=1", [])
        .unwrap();
    assert_eq!(
        remote(
            State(st.clone()),
            Extension(Device(12, 2)),
            HeaderMap::new(),
            Json(body)
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::CONFLICT
    );
    assert_eq!(
        find("subscriptions", Device(12, 2)).await.unwrap().0["quality"]["unavailable"],
        1
    );
    st.db
        .lock()
        .unwrap()
        .execute("DELETE FROM cloud_devices WHERE id=12", [])
        .unwrap();
    assert_eq!(
        find("all", Device(12, 2)).await.unwrap_err().status,
        StatusCode::UNAUTHORIZED
    );
}
