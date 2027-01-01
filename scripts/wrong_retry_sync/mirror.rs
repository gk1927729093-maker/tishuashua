#[cfg(test)]
mod wrong_review {
    use super::*;

    fn fixture() -> Connection {
        let conn = db::open(":memory:");
        profiles::switch(&conn, 7).unwrap();
        conn.execute_batch("
            INSERT INTO banks(id,name,created_at,updated_at) VALUES(1,'合成测试',datetime(),datetime());
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1834)
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at)
            SELECT x,1,'judge',printf('模拟题 %d',x),'对',printf('%016x',x),datetime() FROM n;
        ").unwrap();
        profiles::prepare(&conn).unwrap();
        conn
    }
    fn answer_event(db: &Connection, qid: i64, seq: i64, ok: bool) -> Event {
        let mut ev = Event::fresh(
            reference(db, qid).unwrap(),
            (1_600_000_000 + seq) * 1000,
            Change::Answer {
                mode: "wrong".into(),
                answer: if ok { "对" } else { "错" }.into(),
                correct: ok,
                ms: 500,
                date: format!("2020-09-13 20:26:{:02}", 40 + seq % 20),
            },
        );
        ev.id = format!("{:032x}", seq);
        ev.validate().unwrap();
        ev
    }
    fn check(db: &Connection, expected: (i64, i64, i64, i64)) {
        let result = db
            .query_row(
                "SELECT count(*),coalesce(sum(is_correct),0),
            (SELECT count(*) FROM wrong_questions WHERE status='active'),
            (SELECT count(*) FROM wrong_questions WHERE status='mastered')
            FROM answer_records",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        println!("作答/正确/未掌握/已掌握 {:?}", result);
        assert_eq!(result, expected);
    }
    #[test]
    fn reversed_retry_and_reset() {
        let db = fixture();
        // 三次正确先到，错题记录最后才到。每次送达后直接重放，同时重试一次。
        for seq in [4, 3, 2, 1] {
            let e = answer_event(&db, 17, seq, seq != 1);
            assert!(put(&db, 7, &e, None, false).unwrap());
            assert_eq!(reconcile(&db, 7).unwrap(), 1);
            assert!(!put(&db, 7, &e, None, false).unwrap());
            assert_eq!(reconcile(&db, 7).unwrap(), 0);
            if seq == 2 {
                check(&db, (3, 3, 0, 0));
            }
        }
        check(&db, (4, 3, 0, 1));
        let q = db::get_q(&db, 17).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (1, 3));
        let e = answer_event(&db, 17, 5, false);
        assert!(put(&db, 7, &e, None, false).unwrap());
        assert_eq!(reconcile(&db, 7).unwrap(), 1);
        check(&db, (5, 3, 1, 0));
        let q = db::get_q(&db, 17).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (2, 0));
        let mut e = answer_event(&db, 17, 6, false);
        for (seq, mastered) in [(6, true), (7, false)] {
            e.id = format!("{:032x}", seq);
            e.at += 1000;
            e.data = Change::Wrong {
                mastered,
                date: "2020-09-13 20:26:46".into(),
            };
            e.validate().unwrap();
            assert!(put(&db, 7, &e, None, false).unwrap());
            assert_eq!(reconcile(&db, 7).unwrap(), 1);
            check(&db, if mastered { (5, 3, 0, 1) } else { (5, 3, 1, 0) });
        }
    }
    #[test]
    fn page_retry_and_old_wrong() {
        let db = fixture();
        // 第一题留空，第二题做对，之后每五题错一道，共 366 错。
        let mut page = Vec::new();
        for id in 2..=1834 {
            page.push(answer_event(&db, id, 100 + id, id % 5 != 0));
            if page.len() == 256 || id == 1834 {
                for e in &page {
                    assert!(put(&db, 7, e, None, false).unwrap());
                }
                assert_eq!(reconcile(&db, 7).unwrap(), page.len());
                for e in &page {
                    assert!(!put(&db, 7, e, None, false).unwrap());
                }
                assert_eq!(reconcile(&db, 7).unwrap(), 0);
                page.clear();
            }
        }
        check(&db, (1833, 1467, 366, 0));
        // 第二题新增更早的错答，原有那次正确仍保留，计为连对 1 次。
        let e = answer_event(&db, 2, 1, false);
        assert!(put(&db, 7, &e, None, false).unwrap());
        assert_eq!(reconcile(&db, 7).unwrap(), 1);
        check(&db, (1834, 1467, 367, 0));
        let q = db::get_q(&db, 2).unwrap().unwrap();
        assert_eq!((q.wrong_count, q.correct_streak), (1, 1));
        assert_eq!(db::get_q(&db, 1).unwrap().unwrap().wrong_count, 0);
        let distinct: i64 = db
            .query_row(
                "SELECT count(DISTINCT question_id) FROM answer_records",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(distinct, 1833);
    }
}

#[cfg(test)]
mod wrong_review_local {
    use super::*;

    #[test]
    fn local_and_remote_merge_and_retry() {
        let conn = db::open(":memory:");
        profiles::switch(&conn, 7).unwrap();
        conn.execute_batch("
            INSERT INTO banks(id,name,created_at,updated_at) VALUES(1,'合成测试',datetime(),datetime());
            INSERT INTO questions(id,bank_id,qtype,stem,answer,fingerprint,created_at) VALUES
                (1,1,'judge','合成题一','对','fp1',datetime()),
                (2,1,'judge','合成题二','对','fp2',datetime());
        ").unwrap();
        // 本机顺序刷全对。模拟另一端较早错答第一题，最后才到机。
        for qid in 1..=2 {
            let q = db::get_q(&conn, qid).unwrap().unwrap();
            let ok = crate::question::grade(&q.qtype, &q.answer, "对");
            conn.execute("INSERT INTO answer_records(question_id,bank_id,mode,user_answer,is_correct,answered_at)
                VALUES(?1,1,'order','对',?2,datetime('now','localtime'))",params![qid,ok]).unwrap();
            answer(&conn, conn.last_insert_rowid()).unwrap();
            db::apply_wrong(&conn, &q, ok).unwrap();
        }
        let (_, sent) = page(&conn, 7).unwrap();
        assert_eq!(sent.len(), 2);
        for ev in &sent {
            assert!(!put(&conn, 7, ev, None, false).unwrap());
        }
        assert_eq!(reconcile(&conn, 7).unwrap(), 0);
        let old = Event::fresh(
            reference(&conn, 1).unwrap(),
            1_600_000_000_000,
            Change::Answer {
                mode: "order".into(),
                answer: "错".into(),
                correct: false,
                ms: 800,
                date: "2020-09-13 20:26:40".into(),
            },
        );
        old.validate().unwrap();
        assert!(put(&conn, 7, &old, None, false).unwrap());
        assert_eq!(reconcile(&conn, 7).unwrap(), 1);
        assert!(!put(&conn, 7, &old, None, false).unwrap());
        assert_eq!(reconcile(&conn, 7).unwrap(), 0);
        let q1 = db::get_q(&conn, 1).unwrap().unwrap();
        assert_eq!((q1.wrong_count, q1.correct_streak), (1, 1));
        assert_eq!(q1.wrong_status.as_deref(), Some("active"));
        assert!(db::get_q(&conn, 2).unwrap().unwrap().wrong_status.is_none());
        let stats = conn
            .query_row(
                "SELECT count(*),sum(is_correct),count(DISTINCT question_id) FROM answer_records",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(stats, (3, 2, 2));
        println!("本机 2/2 正确，接收本机回传及更早的外端错答、再重试，最终作答/正确/已做 {:?}，未掌握 1，连对 1",stats);
    }
}
