"""在回环地址验证题库内容匹配、异序导入、分批同步与重复回执。可选提供本地 Word 测试题库。"""
import csv
import io
import json
import os
from pathlib import Path
import sqlite3
import time
import urllib.request
from contextlib import closing


def verify_scale(a,b,c,bases,uid,work,server,owner,http):
    size=1834
    def import_csv(api,title,content):
        return api("import/commit",{"bank_name":title,"format":"csv","content":content})

    def questions(api,bank):
        items=api("practice/start", {"mode":"order", "bank_id":bank})["questions"]
        assert len(items)==size
        return [q["id"] for q in items]

    doc=os.environ.get("TSS_STUDY_DOC")
    start=time.monotonic()
    if doc:
        source=Path(doc)
        assert source.is_file() and source.suffix.lower()==".docx"
        req=urllib.request.Request(bases[0]+"/api/import/prepare?kind=docx&name=study.docx",
                                  source.read_bytes(),{"Content-Type":"application/octet-stream"})
        with http.open(req,timeout=30) as response:
            draft=json.load(response)
        data=a("import/confirm",{"bank_name":"分章练习","ticket":draft["ticket"],"strategy":"skip"})
        sample=Path(__file__).resolve().parents[1]/"dist"/"中国近现代史纲要-1834题.csv"
        content=sample.read_text("utf-8-sig")
    else:
        content="题型,题干,答案,解析,章节\n"+"\n".join(
            f"判断,第 {i} 题的序号是 {i}。,对,序号校验,分组{i//100}" for i in range(size))
        data=import_csv(a,"分章练习",content)
    assert data["inserted"]==size and data["failed"]==0 and data["skipped"]==0
    print("本机隔离导入", "Word" if doc else "CSV", size,"题，识别与写入耗时",round(time.monotonic()-start,3),"秒。")
    bank=data["bank_id"]
    ids=questions(a,bank)
    first=ids[0]
    a(f"questions/{first}",{"bookmarked":True,"note":"仅账号可见，请复习这一题。"},"PATCH")
    a("study/position",dict(account_id=uid,bank=bank,index=271,ids=ids,started=True,mode="order",
                            label="顺序练习",elapsed=150320,graded=[first],answers={str(first):"A"}))
    # 一次提交 315 个答案，在一次 SQLite 事务中写入学习队列。
    exam=a("exam/start",{"bank_id":bank,"count":315,"duration_min":60})
    attempts={str(q["id"]):";".join(["A"]*q["blanks"]) for q in exam["questions"]}
    report=a(f"exam/{exam['exam_id']}/submit",{"answers":attempts})
    assert report["graded_count"]==315 and not report["unanswered_ids"]
    queued=a("study/status")["pending"]
    assert queued>256,queued
    start=time.monotonic()
    page=a("study/sync",{})
    assert page["more"] and page["sent"]==256 and page["pending"]==queued-256
    while page["more"]:
        page=a("study/sync",{})
    assert not page["pending"]
    print(queued,"条改动分批提交，耗时",round(time.monotonic()-start,3),"秒。")
    # 模拟本机提交回执前退出。重发和重取全量都不能增加作答数。
    with closing(sqlite3.connect(work/"first.db")) as db,db:
        db.execute("UPDATE study_state SET cursor=0 WHERE uid=?",(uid,))
        db.execute("UPDATE study_events SET pending=1 WHERE kind='answer' AND account=?",(uid,))
        count=db.execute("SELECT count(*) FROM answer_records").fetchone()[0]
    for n in range(2):
        page={}
        while page.get("more",True):
            page=a("study/sync",{})
        with closing(sqlite3.connect(work/"first.db")) as db:
            assert count==db.execute("SELECT count(*) FROM answer_records").fetchone()[0]
    page=b("study/sync",{})
    assert page["more"]
    while page["more"]:
        page=b("study/sync",{})
    assert page["unmatched"]==queued-1
    import_csv(b,"本机自己的题库","题型,题干,答案\n判断,另一份题库中的内容。,对")
    rows=list(csv.reader(io.StringIO(content)))
    output=io.StringIO()
    writer=csv.writer(output,lineterminator="\n")
    writer.writerow(rows[0])
    writer.writerows(reversed(rows[1:]))
    other=import_csv(b,"其他名字和排序",output.getvalue())
    assert other["inserted"]==size and other["bank_id"]!=bank
    mapped=b("study/status")
    assert mapped["unmatched"]==0 and mapped["applied"]==queued-1,mapped
    order=questions(b,other["bank_id"])
    pos=next(p for p in b("study/positions")["items"] if p["bank"]==other["bank_id"])
    assert pos["ids"]==order[::-1] and pos["index"]==271
    copy=b("questions/"+str(order[-1]))["question"]
    assert copy["note"]=="仅账号可见，请复习这一题。" and copy["bookmarked"]
    assert b("study/status")["applied"]==0
    # 云题库内容与学习记录分开，第三台设备下载后可以重新关联。
    post=a("cloud/upload",{"bank_id":bank})
    assert not post["published"]
    with closing(sqlite3.connect(server)) as db:
        raw=db.execute("SELECT payload FROM cloud_banks WHERE id=?",(post["id"],)).fetchone()[0]
        assert "仅账号可见" not in raw
        assert not any({"note","bookmarked","wrong_status","wrong_count","user_answer"}.intersection(q) for q in json.loads(raw))
        study=json.dumps(db.execute("SELECT data FROM cloud_study").fetchall(),ensure_ascii=False)
        assert not any(word in study for word in ('"stem"','"explanation"','"correct_answer"','"options"'))
        assert db.execute("SELECT COUNT(*) FROM cloud_study WHERE kind='answer'").fetchone()[0]==count
    c("cloud/login",owner)
    page=c("study/sync",{})
    while page["more"]:
        page=c("study/sync",{})
    copied=c("cloud/download",{"remote_id":post["id"]})
    assert copied["imported"]==size
    assert c("study/status")["unmatched"]==0
    found=c(f"banks/{copied['bank_id']}/questions?status=noted")
    assert found["total"]==1 and found["items"][0]["bookmarked"]
    print("题库晚于记录到达、逆序异名、编号改变、回执丢失重试、私有题库下载后自动恢复通过。")
