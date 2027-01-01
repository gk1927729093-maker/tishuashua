#[cfg(test)]
mod wrong_review {
    use super::*;
    use crate::db;

    fn view(db: &Connection, scope: &str) -> Value {
        let resume = Change::Resume {
            mode: "wrong".into(),
            index: 0,
            elapsed: 100,
            order: vec![0, 1, 2],
            mixed: vec![],
            work: vec![
                (0, "对".into(), true),
                (1, "对".into(), true),
                (2, "错".into(), false),
            ],
            label: "合成错题重练".into(),
            started: true,
        };
        unpack(
            db,
            scope,
            "00000000000000000000000000000001",
            1_600_000_000_000,
            resume,
        )
        .unwrap()
        .unwrap()
    }
    fn history(db: &Connection) -> (i64, i64, i64, i64) {
        db.query_row("SELECT count(*),sum(is_correct),(SELECT count(*) FROM wrong_questions WHERE status='active'),
            (SELECT sum(correct_streak) FROM wrong_questions) FROM answer_records",[],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap()
    }

    #[test]
    fn resume_uses_current_key_not_history() {
        let conn = db::open(":memory:");
        profiles::switch(&conn, 7).unwrap();
        let scope = "a".repeat(64);
        conn.execute_batch("
            INSERT INTO banks(id,name,created_at,updated_at) VALUES(1,'合成测试',datetime(),datetime());
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at) VALUES
                (1,1,'judge','模拟题 1','对','fp1',datetime()),
                (2,1,'judge','模拟题 2','对','fp2',datetime()),
                (3,1,'judge','模拟题 3','对','fp3',datetime());
        ").unwrap();
        conn.execute(
            "INSERT INTO bank_links VALUES(1,1,'plaza',7,1,?1,3,3,0,'','','')",
            [&scope],
        )
        .unwrap();
        for qid in 1..=3 {
            conn.execute(
                "INSERT INTO bank_link_items VALUES(?1,1,?2,?3,?2,'')",
                params![qid, qid - 1, format!("{:064x}", qid)],
            )
            .unwrap();
        }
        profiles::prepare(&conn).unwrap();
        for qid in 1..=3 {
            for (mode, text) in [("order", "错"), ("wrong", "对")] {
                if qid == 3 && mode == "wrong" {
                    continue;
                }
                let q = db::get_q(&conn, qid).unwrap().unwrap();
                let ok = crate::question::grade(&q.qtype, &q.answer, text);
                conn.execute("INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,answered_at)
                    VALUES(?1,1,?2,?3,?4,datetime())",params![qid,mode,text,ok]).unwrap();
                mirror::answer(&conn, conn.last_insert_rowid()).unwrap();
                db::apply_wrong(&conn, &q, ok).unwrap();
            }
        }
        assert_eq!(history(&conn), (5, 2, 3, 2));
        let before = view(&conn, &scope);
        assert_eq!(before["results"]["1"]["is_correct"], true);
        assert_eq!(before["results"]["2"]["is_correct"], true);
        assert!(before["results"].get("3").is_none());
        assert_eq!(before["answers"]["3"], "错");
        // 模拟已绑定题库保留主键和 slot，变更标准答案与指纹。
        conn.execute_batch(
            "UPDATE questions SET answer='错',fingerprint='changed'||id WHERE id IN (1,2);
            UPDATE bank_links SET revision=2 WHERE bank_id=1",
        )
        .unwrap();
        profiles::prepare(&conn).unwrap();
        let after = view(&conn, &scope);
        assert_eq!(after["results"]["1"]["is_correct"], false);
        assert_eq!(after["results"]["2"]["is_correct"], false);
        assert!(after["results"].get("3").is_none());
        assert_eq!(after["answers"], before["answers"]);
        assert_eq!(history(&conn), (5, 2, 3, 2));
        println!("相同断点两道已判题：变更前 2/2，变更后 0/2。未提交的一道两次都不计。历史作答/正确/未掌握/连对总数 = {:?}",history(&conn));
    }
}
