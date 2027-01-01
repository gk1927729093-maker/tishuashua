//! 首次启动 / 重置时写入的示例题库（全部为原创示例题）

use crate::models::OptionItem;
use crate::question::{fingerprint, normalize_answer};
use rusqlite::{params, Connection};

pub const DEMO_BANK_NAME: &str = "行测 · 言语理解与表达（示例）";
pub const DEMO_BANK_DESC: &str = "演示题库：言语理解、判断推理、数量关系、常识判断，共 18 题。分享码 DEMO01。";
pub const DEMO_SHARE_CODE: &str = "DEMO01";

struct SeedQ {
    qtype: &'static str,
    stem: &'static str,
    options: &'static [(&'static str, &'static str)],
    answer: &'static str,
    explanation: &'static str,
    chapter: &'static str,
    knowledge: &'static str,
    difficulty: i64,
}

const QUESTIONS: &[SeedQ] = &[
    SeedQ {
        qtype: "single",
        stem: "下列句子中，成语使用不恰当的一项是：",
        options: &[
            ("A", "救援队员处心积虑，连夜转移了被困的村民"),
            ("B", "这部纪录片以翔实的史料再现了那段波澜壮阔的历史"),
            ("C", "面对复杂的局面，他总能审时度势，作出稳妥的决策"),
            ("D", "经过几代人的努力，这项技术已日臻成熟"),
        ],
        answer: "A",
        explanation: "“处心积虑”指千方百计地盘算，多含贬义，用来形容救援队员不恰当，可改为“争分夺秒”。",
        chapter: "言语理解与表达",
        knowledge: "成语辨析",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "阅读以下文字，概括最准确的一项是：\n数字技术正在改变乡村的面貌。一根网线让山里的农产品直达城市餐桌，一部手机让村民足不出户就能办理政务，一块屏幕让乡村孩子共享优质课程。数字乡村建设不仅缩小了城乡差距，也为乡村振兴注入了新动能。",
        options: &[
            ("A", "数字技术让农产品卖得更远"),
            ("B", "数字乡村建设助力缩小城乡差距、推动乡村振兴"),
            ("C", "乡村孩子也能享受到优质教育资源"),
            ("D", "手机已成为村民生活的必需品"),
        ],
        answer: "B",
        explanation: "文段为“分—总”结构，尾句是对全文的总结。A、C 只是举例，D 无中生有。",
        chapter: "言语理解与表达",
        knowledge: "中心理解",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "下列句子中，没有语病的一项是：",
        options: &[
            ("A", "通过这次社会实践活动，使我懂得了团队合作的重要性"),
            ("B", "能否保持良好的心态，是考试取得理想成绩的关键"),
            ("C", "学校图书馆新添置的这批图书，内容涉及文学、历史、科普等多个领域"),
            ("D", "他大约用了整整三个小时才完成这份报告"),
        ],
        answer: "C",
        explanation: "A 缺主语（“通过……使……”）；B 两面对一面；D “大约”与“整整”前后矛盾。",
        chapter: "言语理解与表达",
        knowledge: "病句辨析",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "所有通过体检的人都参加了体能测试，小王没有参加体能测试。由此可以推出：",
        options: &[
            ("A", "小王没有通过体检"),
            ("B", "小王通过了体检"),
            ("C", "小王参加了体检"),
            ("D", "无法判断小王是否通过体检"),
        ],
        answer: "A",
        explanation: "“通过体检 → 参加体能测试”，其逆否命题为“未参加体能测试 → 未通过体检”，因此小王没有通过体检。",
        chapter: "判断推理",
        knowledge: "逻辑判断",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "某商品先涨价 10%，再降价 10%，现价与原价相比：",
        options: &[
            ("A", "相等"),
            ("B", "上涨 1%"),
            ("C", "下降 1%"),
            ("D", "下降 10%"),
        ],
        answer: "C",
        explanation: "设原价为 1，现价 = 1 × 1.1 × 0.9 = 0.99，比原价下降 1%。",
        chapter: "数量关系",
        knowledge: "数量关系",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "甲、乙两地相距 60 公里，一辆汽车从甲地前往乙地，去时速度为 60 公里/小时，返回时速度为 40 公里/小时，则往返的平均速度是每小时多少公里？",
        options: &[
            ("A", "45"),
            ("B", "48"),
            ("C", "50"),
            ("D", "52"),
        ],
        answer: "B",
        explanation: "平均速度 = 总路程 ÷ 总时间 = 120 ÷ (1 + 1.5) = 48（公里/小时），不能直接取 60 和 40 的算术平均。",
        chapter: "数量关系",
        knowledge: "行程问题",
        difficulty: 3,
    },
    SeedQ {
        qtype: "multiple",
        stem: "下列各数中，能被 3 整除的有：",
        options: &[
            ("A", "111"),
            ("B", "232"),
            ("C", "345"),
            ("D", "414"),
        ],
        answer: "A,C,D",
        explanation: "能被 3 整除的数，各位数字之和是 3 的倍数：111→3，345→12，414→9 均符合；232→7 不符合。",
        chapter: "数量关系",
        knowledge: "数字特性",
        difficulty: 1,
    },
    SeedQ {
        qtype: "multiple",
        stem: "下列关于我国古代科技成就的说法，正确的有：",
        options: &[
            ("A", "《九章算术》是中国古代数学的重要著作"),
            ("B", "张衡发明了地动仪"),
            ("C", "祖冲之把圆周率精确到小数点后第七位"),
            ("D", "活字印刷术由蔡伦发明"),
        ],
        answer: "A,B,C",
        explanation: "D 错误：活字印刷术由北宋毕昇发明，蔡伦改进的是造纸术。",
        chapter: "常识判断",
        knowledge: "科技常识",
        difficulty: 2,
    },
    SeedQ {
        qtype: "multiple",
        stem: "下列句子中，使用了比喻修辞手法的有：",
        options: &[
            ("A", "时间是一条无声的河流"),
            ("B", "他的笑声像一阵清脆的铃声"),
            ("C", "他跑得比兔子还快"),
            ("D", "教室里安静得连针掉在地上都能听见"),
        ],
        answer: "A,B,C",
        explanation: "A 是暗喻，B、C 是明喻；D 是夸张。",
        chapter: "言语理解与表达",
        knowledge: "修辞手法",
        difficulty: 2,
    },
    SeedQ {
        qtype: "judge",
        stem: "“只有努力学习，才能取得好成绩”与“如果取得好成绩，那么一定努力学习了”表达的意思一致。",
        options: &[],
        answer: "对",
        explanation: "“只有 A 才 B”等价于“B → A”，两句话含义一致。",
        chapter: "判断推理",
        knowledge: "逻辑判断",
        difficulty: 3,
    },
    SeedQ {
        qtype: "judge",
        stem: "光年是时间单位。",
        options: &[],
        answer: "错",
        explanation: "光年是长度单位，指光在真空中一年内传播的距离。",
        chapter: "常识判断",
        knowledge: "科技常识",
        difficulty: 1,
    },
    SeedQ {
        qtype: "judge",
        stem: "“不刊之论”中的“刊”是“刊登”的意思。",
        options: &[],
        answer: "错",
        explanation: "“刊”是削除、修改的意思。“不刊之论”指不可修改的言论，形容言论精当。",
        chapter: "言语理解与表达",
        knowledge: "成语辨析",
        difficulty: 3,
    },
    SeedQ {
        qtype: "fill",
        stem: "一个等差数列的首项为 3，公差为 4，则它的第 10 项是____。",
        options: &[],
        answer: "39",
        explanation: "a₁₀ = 3 + (10 − 1) × 4 = 39。",
        chapter: "数量关系",
        knowledge: "等差数列",
        difficulty: 2,
    },
    SeedQ {
        qtype: "fill",
        stem: "一件商品按成本价提高 50% 标价，再打八折出售，可获利____%。（填数字）",
        options: &[],
        answer: "20",
        explanation: "设成本为 100，标价 150，打八折后为 120，利润 20，利润率为 20%。",
        chapter: "数量关系",
        knowledge: "利润问题",
        difficulty: 3,
    },
    SeedQ {
        qtype: "fill",
        stem: "我国现存最早的一部完整的农书是《____》。",
        options: &[],
        answer: "齐民要术",
        explanation: "北魏贾思勰所著的《齐民要术》是我国现存最早的一部完整的农书。",
        chapter: "常识判断",
        knowledge: "文史常识",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "下列法律关系中，属于民事法律关系的是：",
        options: &[
            ("A", "税务机关对某企业作出罚款决定"),
            ("B", "张某与李某签订房屋租赁合同"),
            ("C", "公安机关对王某处以行政拘留"),
            ("D", "法院对一起盗窃案件作出判决"),
        ],
        answer: "B",
        explanation: "A、C 属于行政法律关系，D 属于刑事法律关系；B 是平等主体之间的民事法律关系。",
        chapter: "常识判断",
        knowledge: "法律常识",
        difficulty: 2,
    },
    SeedQ {
        qtype: "single",
        stem: "下列节气中，属于夏季的是：",
        options: &[
            ("A", "惊蛰"),
            ("B", "小满"),
            ("C", "白露"),
            ("D", "霜降"),
        ],
        answer: "B",
        explanation: "小满是夏季的第二个节气；惊蛰在春季，白露、霜降在秋季。",
        chapter: "常识判断",
        knowledge: "节气常识",
        difficulty: 1,
    },
    SeedQ {
        qtype: "multiple",
        stem: "下列分数中，能化成有限小数的有：",
        options: &[
            ("A", "3/8"),
            ("B", "5/6"),
            ("C", "7/20"),
            ("D", "4/15"),
        ],
        answer: "A,C",
        explanation: "最简分数的分母只含质因数 2 和 5 时能化成有限小数：8 = 2³，20 = 2² × 5，均符合；6 含因数 3，15 含因数 3，不符合。",
        chapter: "数量关系",
        knowledge: "分数性质",
        difficulty: 2,
    },
];

pub fn seed_if_empty(conn: &Connection) {
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM banks", [], |r| r.get(0)).unwrap_or(0);
    if n == 0 {
        if let Err(e) = seed(conn) {
            eprintln!("写入示例题库失败：{e}");
        }
    }
}

pub fn reset(conn: &mut Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute_batch(
        "DELETE FROM study_cards; DELETE FROM review_schedule; DELETE FROM review_periods; DELETE FROM answer_records; DELETE FROM wrong_questions; DELETE FROM exams; DELETE FROM shares;
         DELETE FROM import_jobs; DELETE FROM questions; DELETE FROM banks;",
    )?;
    seed(&tx)?;
    tx.commit()
}

fn seed(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO banks (name, description, color, source, share_code, created_at, updated_at)
         VALUES (?1, ?2, 'blue', 'demo', ?3, datetime('now','localtime'), datetime('now','localtime'))",
        params![DEMO_BANK_NAME, DEMO_BANK_DESC, DEMO_SHARE_CODE],
    )?;
    let bank_id = conn.last_insert_rowid();
    for (i, q) in QUESTIONS.iter().enumerate() {
        let options: Vec<OptionItem> = q
            .options
            .iter()
            .map(|(k, t)| OptionItem { key: k.to_string(), text: t.to_string() })
            .collect();
        let answer = normalize_answer(q.qtype, q.answer, &options).expect("示例题答案不合法");
        let fp = fingerprint(q.qtype, q.stem, &options, &answer);
        conn.execute(
            "INSERT INTO questions (bank_id, qtype, stem, options, answer, explanation, chapter, knowledge, difficulty, tags, source, fingerprint, sort_index, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', '示例题库', ?10, ?11, datetime('now','localtime'))",
            params![
                bank_id,
                q.qtype,
                q.stem,
                serde_json::to_string(&options).unwrap_or_else(|_| "[]".into()),
                answer,
                q.explanation,
                q.chapter,
                q.knowledge,
                q.difficulty,
                fp,
                i as i64
            ],
        )?;
    }
    conn.execute(
        "INSERT INTO shares (code, bank_id, created_at, import_count, active) VALUES (?1, ?2, datetime('now','localtime'), 0, 1)",
        params![DEMO_SHARE_CODE, bank_id],
    )?;
    Ok(())
}
