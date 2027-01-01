use super::*;

#[tokio::test]
async fn older_server_reports_unavailable_without_changing_profile() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cfg = cloud::CloudConfig {
        base_url: format!("http://{}", listener.local_addr().unwrap()),
        ..Default::default()
    };
    let service =
        tokio::spawn(async move { axum::serve(listener, axum::Router::new()).await.unwrap() });
    let st = AppState {
        db: std::sync::Arc::new(std::sync::Mutex::new(populated())),
        cloud_token: None,
    };
    let request = Exchange {
        selected: vec![Kind::Flags],
        base: None,
        changes: vec![],
    };
    let result = send(&st, &cfg, request).await;
    service.abort();
    assert!(result.err().unwrap().message.contains("暂不支持"));
    assert_eq!(profiles::current(&st.db.lock().unwrap()).unwrap(), ACCOUNT);
}

const ACCOUNT: i64 = 41;
const DEVICE: Device = Device(51, ACCOUNT);
fn server() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    crate::api::devices::init(&db).unwrap();
    db.execute_batch(
        "INSERT INTO cloud_accounts(id,username,name_key,password_hash,created) VALUES
        (41,'合成甲','甲','stub',1),(42,'合成乙','乙','stub',1);
        INSERT INTO cloud_devices(id,token_hash,platform,issued,account_id) VALUES
        (51,X'11','android',unixepoch(),41),(52,X'22','android',unixepoch(),42);",
    )
    .unwrap();
    db
}
fn client(bank: i64, q: i64) -> Connection {
    let db = crate::db::open(":memory:");
    profiles::switch(&db, ACCOUNT).unwrap();
    db.execute_batch(&format!("INSERT INTO banks(id,name,source,created_at,updated_at) VALUES
        ({bank},'我的备考题库','import',datetime(),datetime()),(90,'广场标题','plaza',datetime(),datetime());
        INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at) VALUES
        ({q},{bank},'fill','本机原题','原题答案','0123456789abcdef',datetime()),
        (90,90,'fill','广场原题','广场答案','456789abcdef0123',datetime());")).unwrap();
    db
}
fn populated() -> Connection {
    let db = client(1, 2);
    db.execute_batch(
        "INSERT INTO study_cards(uid,kind,front,back,hint,peer,due,marks) VALUES
        (41,'points','采分点','第一行'||char(10)||'第二行','',NULL,NULL,'[true,false]'),
        (41,'pair','对照卡','我的易混点','',2,'2027-01-02','null'),
        (41,'question','广场原题','广场答案','',NULL,NULL,'null'),
        (41,'pair','私有对照','广场答案','',90,NULL,'null'),
        (42,'note','其他账号','其他账号的内容','',NULL,NULL,'null'),
        (0,'note','访客','访客内容','',NULL,NULL,'null');
        INSERT INTO review_flags VALUES (41,2,'2026-12-30 14:01:02'),(42,90,datetime());",
    )
    .unwrap();
    db
}
fn request(mode: &str, selected: Value, local: Value) -> Request {
    serde_json::from_value(
        json!({"account_id":ACCOUNT,"mode":mode,"selected":selected,"local":local}),
    )
    .unwrap()
}
fn all(mode: &str) -> Request {
    let local = if mode == "upload" {
        json!({"plans":{"courses":{"1":{"date":"2027-01-08","reserve":2,"target":30}},"budget":40,"subject":1},
        "pace":{"enabled":true,"seconds":20,"special":{"2":47}}})
    } else {
        json!({})
    };
    request(mode, json!(["plans", "flags", "pace", "cards"]), local)
}
fn get(db: &Connection, client: Device, selected: Vec<Kind>) -> Result<Snapshot> {
    exchange(
        db,
        client,
        Exchange {
            selected,
            base: None,
            changes: vec![],
        },
    )
}
fn evaluate(
    db: &Connection,
    server: &Connection,
    req: &Request,
) -> Result<(Value, Option<Exchange>)> {
    let tx = db.unchecked_transaction()?;
    let snapshot = get(server, DEVICE, req.selected.clone())?;
    let cloud = index(&tx, &req.selected, snapshot.items)?;
    let device = collect(&tx, req)?;
    let v = review(&tx, req, "test-session", device, cloud)?;
    tx.commit()?;
    Ok(v)
}
fn confirm(db: &Connection, cloud: &Connection, req: &mut Request) -> Value {
    let (summary, patch) = evaluate(db, cloud, req).unwrap();
    assert!(patch.is_none());
    assert_eq!(summary["applied"], 0);
    req.token = Some(summary["token"].as_str().unwrap().into());
    let (receipt, patch) = evaluate(db, cloud, req).unwrap();
    if let Some(changes) = patch {
        exchange(cloud, DEVICE, changes).unwrap();
    }
    req.token = None;
    receipt
}
fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

#[test]
fn opt_in_is_private_and_remaps_all_four_kinds() {
    let cloud = server();
    let source = populated();
    let mut send = all("upload");
    let (preview, _) = evaluate(&source, &cloud, &send).unwrap();
    assert_eq!(preview["stats"]["cards"]["skipped"], 2);
    assert_eq!(count(&cloud, "cloud_study_options"), 0);
    assert_eq!(confirm(&source, &cloud, &mut send)["applied"], 8);
    assert_eq!(confirm(&source, &cloud, &mut send)["applied"], 0);
    assert_eq!(count(&cloud, "cloud_study"), 0);
    let text = serde_json::to_string(&get(&cloud, DEVICE, send.selected.clone()).unwrap()).unwrap();
    for word in [
        "本机原题",
        "原题答案",
        "广场",
        "其他账号",
        "访客",
        "我的备考题库",
        "test-session",
    ] {
        assert!(!text.contains(word));
    }
    let other = get(&cloud, Device(52, 42), send.selected.clone()).unwrap();
    assert!(other.items.is_empty());
    assert!(get(&cloud, Device(51, 42), send.selected.clone()).is_err());
    let target = client(37, 77);
    let mut get_all = all("restore");
    let (preview, _) = evaluate(&target, &cloud, &get_all).unwrap();
    assert_eq!(count(&target, "study_cards"), 0);
    assert_eq!(count(&target, "review_flags"), 0);
    assert_eq!(preview["local"]["plans"]["courses"]["37"]["target"], 30);
    let receipt = confirm(&target, &cloud, &mut get_all);
    assert_eq!(receipt["applied"], 8);
    assert_eq!(receipt["local"]["plans"]["subject"], 37);
    assert_eq!(receipt["local"]["pace"]["special"], json!({"77":47}));
    assert_eq!(
        target
            .query_row("SELECT peer FROM study_cards WHERE kind='pair'", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap(),
        77
    );
    assert_eq!(
        target
            .query_row("SELECT qid FROM review_flags", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        77
    );
    get_all.local = serde_json::from_value(receipt["local"].clone()).unwrap();
    assert_eq!(confirm(&target, &cloud, &mut get_all)["applied"], 0);
    assert_eq!(count(&target, "study_cards"), 2);
    cloud
        .execute("DELETE FROM cloud_accounts WHERE id=41", [])
        .unwrap();
    assert_eq!(count(&cloud, "cloud_study_options"), 0);
}

#[test]
fn changed_questions_and_hidden_banks_are_never_guessed() {
    let cloud = server();
    confirm(&populated(), &cloud, &mut all("upload"));
    let db = client(1, 2);
    db.execute("UPDATE questions SET answer='不同答案' WHERE id=2", [])
        .unwrap();
    let req = all("restore");
    let p = evaluate(&db, &cloud, &req).unwrap().0;
    assert_eq!(p["stats"]["flags"]["skipped"], 1);
    assert_eq!(p["stats"]["pace"]["skipped"], 1);
    assert_eq!(p["stats"]["cards"]["skipped"], 1);
    db.execute("INSERT INTO local_trash VALUES(41,1,datetime())", [])
        .unwrap();
    let p = evaluate(&db, &cloud, &req).unwrap().0;
    assert_eq!(p["stats"]["plans"]["skipped"], 2);
    profiles::switch(&db, 42).unwrap();
    assert!(evaluate(&db, &cloud, &req).is_err());
}

#[test]
fn stale_previews_cannot_commit_on_either_side() {
    let cloud = server();
    let source = populated();
    let mut req = all("upload");
    let token = evaluate(&source, &cloud, &req).unwrap().0["token"]
        .as_str()
        .unwrap()
        .to_owned();
    req.token = Some(token);
    let patch = evaluate(&source, &cloud, &req).unwrap().1.unwrap();
    let mut just_pace = request(
        "upload",
        json!(["pace"]),
        json!({"pace":{"enabled":false,"seconds":8,"special":{}}}),
    );
    assert_eq!(confirm(&source, &cloud, &mut just_pace)["applied"], 1);
    assert_eq!(count(&cloud, "cloud_study_options"), 1);
    assert!(exchange(&cloud, DEVICE, patch).is_err());
    assert!(evaluate(&source, &cloud, &req).is_err());
    req.token = None;
    let receipt = confirm(&source, &cloud, &mut req);
    assert_eq!(receipt["stats"]["pace"]["conflicts"], 1);
    assert_eq!(receipt["applied"], 7);
    let target = client(3, 4);
    let mut pull = all("restore");
    let p = evaluate(&target, &cloud, &pull).unwrap().0;
    assert_eq!(p["local"]["pace"]["seconds"], 8);
    pull.token = Some(p["token"].as_str().unwrap().to_owned());
    target
        .execute("INSERT INTO review_flags VALUES(41,4,datetime())", [])
        .unwrap();
    assert!(evaluate(&target, &cloud, &pull).is_err());
    assert_eq!(count(&target, "study_cards"), 0);
    pull.token = Some("0.expired".into());
    assert!(evaluate(&target, &cloud, &pull).is_err());
}

#[test]
fn overwrite_requires_explicit_category_and_malformed_input_fails_closed() {
    let cloud = server();
    let device = populated();
    confirm(&device, &cloud, &mut all("upload"));
    let mut pull = request(
        "restore",
        json!(["pace"]),
        json!({"pace":{"enabled":false,"seconds":15,"special":{"2":10}}}),
    );
    let p = evaluate(&device, &cloud, &pull).unwrap().0;
    assert_eq!(p["stats"]["pace"]["conflicts"], 2);
    assert_eq!(p["local"]["pace"]["seconds"], 15);
    assert_eq!(p["overwrite"]["pace"]["seconds"], 20);
    pull.token = Some(p["token"].as_str().unwrap().into());
    pull.replace = vec![Kind::Pace];
    let receipt = evaluate(&device, &cloud, &pull).unwrap().0;
    assert_eq!(receipt["local"]["pace"]["special"]["2"], 47);
    assert_eq!(receipt["applied"], 2);
    assert!(get(&cloud, DEVICE, vec![]).is_err());
    assert!(get(&cloud, DEVICE, vec![Kind::Pace, Kind::Pace]).is_err());
    assert!(index(&device, &[Kind::Flags], vec![Item::Budget(20)]).is_err());
    assert!(index(
        &device,
        &[Kind::Pace],
        vec![Item::Clock {
            enabled: true,
            seconds: 3601
        }]
    )
    .is_err());
    assert!(serde_json::from_value::<Request>(
        json!({"account_id":41,"mode":"upload","selected":["pace"],"local":{"secret":"x"}})
    )
    .is_err());
    let invalid = request("upload", json!(["flags"]), json!({"plans":{"courses":{}}}));
    assert!(collect(&device, &invalid).is_err());
}
