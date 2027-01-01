"""版本 0.6 与 0.7 的隔离端到端回归。只使用临时账号、数据库和自建版本清单。"""
from contextlib import ExitStack, closing
from pathlib import Path
from urllib.parse import urlencode
from concurrent.futures import ThreadPoolExecutor
import os, sys, json, sqlite3, secrets, subprocess, tempfile, time
from study_sync_test import request, provision, client_for, running, instance, sync, counts, ROOT

from build_version import CODE, VERSION, future_version


def release(path, code, notify=True):
    build = {"bytes": 12345678, "sha256": "a" * 64}
    data = {"code":code, "version":{8:"0.6.0", CODE:VERSION, CODE+1:future_version()}[code],
            "notify":notify,"published":"2026-12-28","android":build,
            "notes":["优化阅读体验，保留原文滚动位置。","支持多空选词和共用材料。"]}
    if code==CODE:
        data["notes"]=json.loads((ROOT/"deploy"/f"release-{VERSION}.json").read_text("utf-8"))["notes"]
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data,ensure_ascii=False),encoding="utf-8")
    tmp.replace(path)

def main():
    exe = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss060-") as folder, ExitStack() as stack:
        work=Path(folder)
        server=work/"cloud.db"
        manifest=work/"release.json"
        release(manifest,CODE)
        env=dict(os.environ,TISHUA_ANDROID_RELEASE_FILE=str(manifest),TISHUA_DB=str(server),TISHUA_CLOUD_ONLY="1",TISHUA_CLOUD_TOKEN="")
        owner=dict(username="星河同学",password=secrets.token_hex(6))
        person=dict(username="林间自习室",password=secrets.token_hex(3))
        provision(exe,env,owner)
        port=stack.enter_context(running(exe,folder,env))
        url=f"http://127.0.0.1:{port}"
        cloud=request(url)
        client=client_for(work,url)
        urls=[stack.enter_context(instance(client,work,"",role)) for role in ("station","first","second")]
        s,a,b=map(request,urls)
        s("cloud/login",owner)
        invited=s("cloud/admin/invite",{})["code"]
        uid=a("cloud/register",{**person,"invite":invited})["account_id"]
        b("cloud/login",person)
        admin="cloud/admin/members"
        assert cloud(admin,{},reject=True)==401
        assert a(admin,{},reject=True)==403
        s("cloud/admin/role",dict(username=person["username"],admin=True,password=owner["password"]))
        assert b(admin,{"view":"invites"},reject=True)==403
        assert a(admin,{"view":"detail","id":uid},reject=True)==403
        code=a("cloud/admin/invite",{})["code"]
        guest=cloud("cloud/register",dict(username="青禾",password=secrets.token_hex(4),invite=code))
        a("cloud/admin/invite",{})
        a("cloud/admin/invite",{"revoke":True})
        a("cloud/admin/invite",{})
        with closing(sqlite3.connect(server)) as db,db:
            db.execute("UPDATE cloud_invites SET expires=unixepoch()-1 WHERE issuer=?",(uid,))
        a("cloud/admin/invite",{})
        check=s(admin,{"view":"invites","id":uid})
        assert check["total"]==4 and {r["status"] for r in check["items"]}=={"pending","expired","revoked","used"}
        assert not any(x in str(check) for x in (invited,code,"code_hash","token","password"))
        assert s(admin,{"view":"invites","query":"青禾","filter":"used"})["total"]==1
        assert s(admin,{"view":"detail","id":guest["account_id"]})["issuer"]==person["username"]
        assert s(admin,{"filter":"admin"})["total"]==1
        print("仅站主访问、普通管理员即时拦截、邀请码来源与四种状态通过。")
        fixture=a("import/sample")["english"]
        ident=a("import/commit",dict(bank_name="英语专项练习",format="csv",content=fixture))["bank_id"]
        def start(call,mode,bank=ident):
            return call("practice/start",dict(bank_id=bank,mode=mode))["questions"]
        public=start(a,"order")
        qs=start(a,"memorize")
        assert len(qs)==8 and set(x["qtype"] for x in qs)=={"reading","word_bank","cloze"}
        assert not any("answer" in x or "explanation" in x for x in public)
        assert qs[0]["passage"]==qs[2]["passage"] and len(qs[0]["passage"])>200
        ids=[x["id"] for x in qs]
        assert a("practice/answer",dict(question_id=ids[0],mode="memorize",answer="B"),reject=True)==400
        assert counts(work/"first.db")==0
        payload=dict(bank_id=ident,qtype="word_bank",answer="A;A",stem="___ then ___",options=qs[3]["options"])
        a(f"banks/{ident}/questions",payload,reject=True)
        a(f"questions/{ids[3]}",dict(stem="___ only",note="应回滚"),"PATCH",reject=True)
        assert a(f"questions/{ids[3]}")["question"]["note"]==""
        private_text="个人备注不能出现在站主面板"
        a(f"questions/{ids[0]}",dict(bookmarked=True,note=private_text),"PATCH")
        for i,answer in ((0,"B"),(3,"B;D;A"),(4,"C;D;A"),(6,"A")):
            assert a("practice/answer",dict(question_id=ids[i],answer=answer))["is_correct"]==(i in (0,4))
        a(f"wrong/{ids[6]}/master",{})
        for mode,pos in (("order",1),("memorize",4)):
            a("study/position",dict(account_id=uid,bank=ident,index=pos,mode=mode,ids=ids,started=True))
        sync(a)
        meta=a("cloud/upload",dict(bank_id=ident))
        assert not s("cloud/plaza?q=English")["total"]
        info=a("cloud/remote")["banks"][0]
        a("cloud/publish",dict(remote_id=meta["id"],published=True,revision=info["revision"]))
        second=b("cloud/download",dict(remote_id=meta["id"]))["bank_id"]
        sync(b)
        assert start(b,"memorize",second)[0]["passage"]==qs[0]["passage"]
        assert {v["mode"]:v["index"] for v in b("study/positions")["items"]}=={"order":1,"memorize":4}
        legacy=cloud("cloud/login",person)["token"]
        old=cloud("cloud/study",{"after":0,"events":[]},token=legacy)
        assert not [v for v in old["events"] if v["data"].get("mode")=="memorize"]
        detail=s(admin,{"view":"detail","id":uid})
        assert private_text not in str(detail) and all(k not in str(detail) for k in ("password","token","code_hash","was warm"))
        assert detail["banks"]["published"]==1 and detail["invitations"]["used"]==1
        for k,v in dict(attempts=4,questions=4,correct=2,stars=1,notes=1,mastered=1,wrong=1,resume=1,memorize=1).items():
            assert detail["study"][k]==v,(k,detail["study"][k])
        star=a("practice/start",dict(bank_id=ident,mode="memorize",review="star"))["questions"]
        active=a("practice/start",dict(bank_id=0,mode="memorize",review="wrong"))["questions"]
        assert [x["id"] for x in star]==[ids[0]] and [x["id"] for x in active]==[ids[3]]
        a("study/position",dict(account_id=uid,bank=0,mode="memorize",ids=[ids[3]]))
        sync(a);sync(b)
        slots=b("study/positions")["items"]
        assert len(slots)==3 and any(x["bank"]==0 and x["mode"]=="memorize" for x in slots)
        a("study/position",dict(account_id=uid,bank=0,mode="memorize",clear=True))
        sync(a);sync(b)
        assert any(x["bank"]==0 and x.get("clear") for x in b("study/positions")["items"])
        print("三种英语题型上传下载、独立双断点跨端还原、旧版隔离、错题统计及私人笔记隔离通过。")
        other=a("import/commit",dict(bank_name="中国近现代史纲要 · 示例 1834",format="csv",content="题型,题干,答案,章节,知识点,标签\n判断,示例题不会计入真实数据,对,新文化运动,历史,近史自测"))["bank_id"]
        a("cloud/upload",dict(bank_id=other))
        def find(q):
            return s("cloud/plaza?"+urlencode({"q":q}))["total"]
        assert find("中国 纲要")==0
        m=next(x for x in a("cloud/remote")["banks"] if "纲要" in x["name"])
        a("cloud/publish",dict(remote_id=m["id"],published=True,revision=m["revision"]))
        for q in ("近代史","近代史纲要","中国 纲要","１８３４","新文化运动","近史自测","中国\u200b 近代史"):
            assert find(q)==1,q
        assert find("中国 不存在")==0 and find("英语 推理判断")==1
        print("广场简称、全角、不可见字符、多词、知识点与未发布隔离通过。")
        assert not a("update")["available"]
        release(manifest,8)
        assert b("update",reject=True)==400  # 新通道拒收旧编码
        release(manifest,CODE)
        assert not b("update")["available"]
        release(manifest,CODE)
        with ThreadPoolExecutor() as pool:
            watch=pool.submit(a,f"update?after={CODE}")
            time.sleep(.4)
            release(manifest,CODE+1,False)
            time.sleep(4)
            assert not watch.done() and b("update")["available"]
            release(manifest,CODE+1,True)
            push=watch.result(12)
            assert push["available"] and push["android_url"]==url+f"/releases/{CODE+1}/android.apk"
        manifest.write_text('{"url":"https://invalid.example"}',encoding="utf8")
        assert a("update",reject=True)==400
        release(manifest,CODE)
        print("新旧版本比较、静默发布、在线推送与异常版本清单拦截通过。")
        if "--ui" in sys.argv:
            subprocess.run(["node",str(ROOT/"scripts"/"features060_ui.cjs"),*urls,str(ident),str(manifest)],check=True)
        paper=a("exam/start",dict(bank_id=ident,count=8,duration_min=8))
        assert len(paper["questions"])==8 and not any("answer" in x for x in paper["questions"])
        for kind in ("reading","cloze"):
            places=[i for i,q in enumerate(paper["questions"]) if q["qtype"]==kind]
            assert places==list(range(min(places),max(places)+1))
        exam_id=paper["exam_id"]
        for q in qs:
            a(f"exam/{exam_id}/answer",dict(question_id=q["id"],answer=q["answer"]))
        assert a(f"exam/{exam_id}/submit",{})["correct_count"]==8
        print("阅读、选词、完形混排组卷及交卷满分通过。")
        # 完整模拟卷只用脚本生成的材料，任何真实文件都不会发送到此临时服务。
        from english_paper_test import example
        fixture=example(work,True).read_text('utf-8-sig')
        sample=a("import/commit",dict(bank_name="课堂模拟卷",format="csv",content=fixture))["bank_id"]
        generated=start(a,"memorize",sample)
        assert len(generated)==51
        a("questions/"+str(generated[0]["id"]),{"note":"不得出现在广场的个人笔记","bookmarked":True},"PATCH")
        uploaded=a("cloud/upload",{"bank_id":sample})
        assert not s("cloud/plaza?"+urlencode({"q":"课堂模拟卷"}))["total"]
        rev=next(r["revision"] for r in a("cloud/remote")["banks"] if r["id"]==uploaded["id"])
        route=f"cloud/plaza/{uploaded['id']}/trial"
        assert s(route,reject=True)==404
        assert cloud(f"cloud/public/{uploaded['id']}/trial",reject=True)==401
        a("cloud/publish",dict(remote_id=uploaded["id"],published=True,revision=rev))
        for term in ["听力","仔细阅读","翻译","选词填空"]:
            assert any(v["id"]==uploaded["id"] for v in s("cloud/plaza?"+urlencode({"q":term}))["banks"]),term
        metrics=s("stats")
        entry=lambda:next(x for x in s("cloud/plaza?kind=word_bank&days=7")["banks"] if x["id"]==uploaded["id"])
        before=entry()["downloads"]
        assert len(s(route)["questions"])==3
        assert not any("note" in q or "bookmarked" in q for q in s(route)["questions"])
        assert entry()["downloads"]==before and s("stats")==metrics
        assert all(x["id"]!=uploaded["id"] for x in s("cloud/plaza?kind=judge")["banks"])
        copied=s("cloud/plaza/download",{"remote_id":uploaded["id"]})["bank_id"]
        restored=start(s,"memorize",copied)
        fields="qtype chapter original_no book_page stem passage options answer explanation".split()
        assert len(restored)==len(generated)
        for orig,cp in zip(generated,restored):
            assert all(cp.get(k)==orig.get(k) for k in fields)
            assert not cp.get("bookmarked") and not cp.get("note")
        sections=s(f"exam/options?bank_id={copied}")["sections"]
        exam=s("exam/start",dict(bank_id=copied,paper={k:v[0] for k,v in sections.items()}))
        assert len(exam["questions"])==26
        assert s("cloud/upload",dict(bank_id=copied),reject=True)==403
        a("cloud/publish",dict(remote_id=uploaded["id"],published=False,revision=next(x["revision"] for x in a("cloud/remote")["banks"] if x["id"]==uploaded["id"])))
        assert s(route,reject=True)==404
        print("未登录、私有、已撤回均不能试做。试做三题不计个人统计或下载。")
        print("合成 51 题登录发布、按题型搜索、跨账号下载、原文和 15 个选项逐项核对、笔记隔离与正卷组卷通过。")
        for path in work.glob("*.db"):
            with closing(sqlite3.connect(path)) as db:
                assert db.execute("pragma quick_check").fetchone()[0]=="ok"
                assert db.execute("pragma foreign_key_check").fetchall()==[]

if __name__=="__main__":
    main()
