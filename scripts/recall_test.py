"""专项复习只用合成题目，模型请求只发给回环模拟器。"""
from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread

from build_version import VERSION
from study_sync_test import request
from wrong_retry_test import bank, grade, instance


class Model(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        query = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.calls.append(query["messages"][-1]["content"])
        if isinstance(self.calls[-1],list):
            answer = {"questions":[{"type":"单选","stem":"看图选出圆形。","options":{"A":"甲","B":"乙"},"answer":"A","source":"P1"}]}
        else:
            answer = {"explanation":"仅供测试。", "quotes":["A calm lake", "invented words."]}
        data = json.dumps({"choices":[{"message":{"content":json.dumps(answer)}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def verify(exe, folder, out):
    db = folder / "recall.db"
    with instance(exe,db,VERSION) as (_,url,_), ThreadingHTTPServer(("127.0.0.1",0),Model) as mock, ExitStack() as cleanup:
        Thread(target=mock.serve_forever, daemon=True).start()
        cleanup.callback(mock.shutdown)
        api = request(url)
        bid,(qid,other) = bank(api,"专项",2)
        grade(api,other,"B,C")
        passage="A calm lake in May. Two birds are swimming."
        fields=dict(stem="What is in the lake?",qtype="reading",passage=passage,answer="A",
                    options=[{"key":"A","text":"Birds"},{"key":"B","text":"Fish"}],
                    explanation="【推演】\ni | count\n1 | 3\n2 | 4",note="私有笔记不包含在请求中")
        api(f"questions/{qid}",fields,"PATCH")
        api(f"questions/{qid}",dict(note=fields["note"]),"PATCH")
        dest=dict(base_url=f"http://127.0.0.1:{mock.server_port}/v1",model="offline")
        api("settings/ai",dict(dest,api_key="local-synthetic"),"PUT")
        assert api("ai/tutor",dict(dest,prompt="why",material="none",model="other"),reject=True)==400
        before=api(f"banks/{bid}")["stats"]
        subprocess.run(["node",str(Path(__file__).with_name("recall_ui.cjs")),url,str(bid),str(qid),str(other),str(out or folder)],check=True)
        assert before==api(f"banks/{bid}")["stats"]
        assert len(Model.calls)==1 and passage in Model.calls[0] and fields["note"] not in Model.calls[0],Model.calls
        subprocess.run(["node",str(Path(__file__).with_name("photos_ui.cjs")),url,str(out or folder)],check=True)
        assert len(Model.calls)==2 and len(Model.calls[1])==4
        assert "答案页" in Model.calls[1][2]["text"]
        assert "data:image/jpeg;base64," in Model.calls[1][1]["image_url"]["url"]
        new=next(b for b in api("banks")["banks"] if b["name"]=="图文测试")
        q=api(f"banks/{new['id']}/questions")["items"][0]
        route=f"questions/{q['id']}/media"
        assert set(api(route))=={"A"} and set(api(route+"?source=true"))=={"source"}
        assert api(route,dict(slot="A",data="invalid"),reject=True)==400
        assert set(api(route))=={"A"}
        data=api("cards")["items"]
        assert [c["kind"] for c in data]==["pair","points","word"]
        assert data[0]["peer"]==other and not data[0]["ready"]
        assert data[1]["marks"]==[True,False] and "________" in data[2]["front"]
        for i in range(20):
            api("cards",dict(kind="note",front=str(i),back="正文"))
        assert api("cards")["more"] and len(api("cards?offset=20")["items"])==3
        assert api("cards/"+str(data[1]["id"]),[True],reject=True)==400
    with closing(sqlite3.connect(db)) as c:
        c.execute("INSERT INTO study_cards(uid,kind,front,back,hint) VALUES(111,'note','来自其他学习空间','文字','')")
        hidden=c.execute("SELECT last_insert_rowid()").fetchone()[0]
        c.commit()
    with instance(exe,db,VERSION) as (_,url,_):
        api=request(url)
        assert api(f"cards/{hidden}",method="DELETE",reject=True)==404
        assert api("cards?offset=20")["items"]==data
        assert set(api(route))=={"A"} and set(api(route+"?source=true"))=={"source"}
        api("demo/reset",{})
        assert not api("cards")["items"]
    print("三类复习卡、次日易混题、分批读取、隔离与重启、重复自评不改成绩、讲题材料核对通过。")


if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="tss-cards-") as tmp:
        verify(Path(sys.argv[1]).resolve(),Path(tmp),sys.argv[2] if len(sys.argv)>2 else None)
