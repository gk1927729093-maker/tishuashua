"""用实际 v0.7.2 版本在隔离数据库中创建题库，再原地升级到 v0.8.1，整个测试只访问回环地址。"""
from contextlib import closing
from pathlib import Path
import os
import secrets
import sqlite3
import sys
import tempfile

from account_cloud_test import running
from account_ui_test import client_for
from bank_updates_test import add, check_private_marks, ids, question, set_private_marks, version
from study_sync_test import provision, request, sync
from ui_smoke_test import instance


def main():
    assert __debug__ and len(sys.argv) == 4, "参数为待测服务端、旧版服务端和旧版工程目录。"
    exe, previous, source = [Path(x).resolve(strict=True) for x in sys.argv[1:]]
    assert 'version = "0.7.2"' in (source / "Cargo.toml").read_text("utf-8")
    with tempfile.TemporaryDirectory(prefix="tss-upgrade-") as folder:
        work = Path(folder)
        old, new = work / "old", work / "new"
        old.mkdir()
        new.mkdir()
        db = work / "cloud.db"
        env = {**os.environ, "TISHUA_DB": str(db), "TISHUA_CLOUD_ONLY": "1", "TISHUA_HOST": "127.0.0.1",
               "TISHUA_CLOUD_TOKEN": ""}
        owner = {"username": "迁移测试站主", "password": secrets.token_hex(6)}
        member = {"username": "迁移测试成员", "password": secrets.token_hex(5)}
        provision(previous, env, owner)
        with running(previous, folder, env) as port:
            url = f"http://127.0.0.1:{port}"
            legacy = client_for(old, url, "tss-legacy-client", source)
            with instance(legacy, work, "", "host") as a_url, instance(legacy, work, "", "study") as b_url:
                a, b = request(a_url), request(b_url)
                uid = a("cloud/login", owner)["account_id"]
                student = b("cloud/register", {**member, "invite": a("cloud/admin/invite", {})["code"]})["account_id"]
                source_id = a("banks", {"name": "数字与常识 · 迁移测试"})["id"]
                old_ids = [add(a, source_id, stem) for stem in ("二是奇数。", "三是质数。", "五是奇数。")]
                cloud = a("cloud/upload", {"bank_id": source_id})["id"]
                rev = a("cloud/remote")["banks"][0]["revision"]
                a("cloud/publish", {"remote_id": cloud, "revision": rev, "published": True})
                private_id = a("cloud/download", {"remote_id": cloud})["bank_id"]
                bank = b("cloud/plaza/download", {"remote_id": cloud})["bank_id"]
                old_items = ids(b, bank)
                set_private_marks(b, student, bank, old_items)
                assert not question(a, old_ids[0])["bookmarked"]
        with closing(sqlite3.connect(db)) as con:
            assert not con.execute("SELECT 1 FROM sqlite_master WHERE name='bank_releases'").fetchone()
            original = con.execute("SELECT id,revision,payload,downloads FROM cloud_banks").fetchall()
        print("v0.7.2 实例已创建私有库、广场库、原库、账号及进度。")
        with running(exe, folder, env, port):
            client = client_for(new, url, "tss-upgrade-client")
            with closing(sqlite3.connect(db)) as con:
                assert con.execute("SELECT id,revision,payload,downloads FROM cloud_banks").fetchall() == original
                assert con.execute("SELECT count(*) FROM bank_releases").fetchone() == (1,)
            with instance(client, work, "", "host") as a_url, instance(client, work, "", "study") as b_url:
                a, b = request(a_url), request(b_url)
                A, B = version(a, uid), version(b, student)
                assert a("settings/cloud")["account_id"] == uid and b("settings/cloud")["account_id"] == student
                check_private_marks(b, bank, old_items)
                assert not question(b, old_items[0])["can_report"]
                assert [x["bank_id"] for x in B("status")["matches"]] == [bank]
                # 另一个新副本先发起纠错，并在旧副本认领前发布新版本。
                copy = a("cloud/plaza/download", {"remote_id": cloud})["bank_id"]
                issue = a("cloud/corrections", {"action": "submit", "question_id": ids(a, copy)[0],
                                                "category": "answer", "message": "二是偶数。"})
                latest = a("cloud/corrections", {"action": "approve", "id": issue["id"], "answer": "错"})["revision"]
                assert {x["bank_id"] for x in A("status")["matches"]} == {source_id, private_id}
                assert len(B("status")["matches"]) == 1
                b(f"questions/{old_items[0]}", {"explanation": "本机改动测试"}, "PATCH")
                assert B("status")["matches"] == []
                assert B("link", bank_id=bank, remote_id=cloud, revision=latest, reject=True) == 409
                b(f"questions/{old_items[0]}", {"explanation": ""}, "PATCH")
                for send, local in [(A, source_id), (A, private_id), (B, bank)]:
                    send("link", bank_id=local, remote_id=cloud, revision=latest)
                    assert next(x for x in send("status")["updates"] if x["bank_id"] == local)["latest"] == latest
                    assert send("preview", bank_id=local, revision=latest)["changed"] == 1
                    send("apply", bank_id=local, revision=latest)
                assert ids(b, bank) == old_items and ids(a, source_id) == old_ids
                sync(b)
                check_private_marks(b, bank, old_items)
                assert question(b, old_items[0])["answer"] == "错"
                assert question(b, old_items[0])["can_report"]
                assert not question(a, old_ids[0])["can_report"]
                assert not question(a, old_ids[0])["note"]
                print("新版保留旧登录、公开状态、下载量和原题编号，旧库关联仅接受标题及内容均一致的版本。")
        with running(exe, folder, env, port), instance(client, work, "", "study") as url:
            b = request(url)
            assert not version(b, student)("status")["updates"]
            check_private_marks(b, bank, old_items)
            assert question(b, old_items[0])["answer"] == "错"
        for file in work.glob("*.db"):
            with closing(sqlite3.connect(file)) as conn:
                assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        print("v0.8.1 先修订后关联、二次启动及学习数据完整性验证通过。")


if __name__ == "__main__":
    main()
