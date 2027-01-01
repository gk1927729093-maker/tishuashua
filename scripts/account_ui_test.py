"""用本机独立服务和两个临时客户端，验证注册、发布、登录下载和退出后的副本隔离。"""
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path

from account_cloud_test import running
from ui_smoke_test import instance

ROOT = Path(__file__).resolve().parents[1]


def client_for(work, address, binary="tss-test-client", source=ROOT):
    assert binary in ("tss-test-client", "tss-bank-client", "tss-legacy-client", "tss-upgrade-client")
    # 仅测试副本替换服务器常量。交付包不读取任何可改变账号服务器地址的变量。
    app = work / "test-app"
    app.mkdir()
    for directory in ("src", "static"):
        shutil.copytree(source / directory, app / directory)
    (app / "samples").mkdir()
    shutil.copy2(ROOT / "samples" / "英语专项练习.csv", app / "samples")
    shutil.copy2(source / "Cargo.lock", app / "Cargo.lock")
    manifest = (source / "Cargo.toml").read_text("utf-8")
    (app / "Cargo.toml").write_text(
        manifest + f'\n[[bin]]\nname = "{binary}"\npath = "src/main.rs"\n', encoding="utf-8"
    )
    cloud = app / "src" / "api" / "cloud.rs"
    text = cloud.read_text("utf-8")
    url = 'pub const PRIVATE_SERVER: &str = "https://akun.uno/tishuashua";'
    assert text.count(url) == 1
    cloud.write_text(text.replace(url, f'pub const PRIVATE_SERVER: &str = "{address}";'), encoding="utf-8")
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    subprocess.run(
        ["cargo","build","--quiet","--locked","--features","desktop-preview","--bin",binary,
         "--target-dir", str(target)], cwd=app, check=True
    )
    return (target / "debug" / (binary + ".exe" if os.name == "nt" else binary)).resolve(strict=True)


def main():
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("请启用断言并提供服务端可执行文件路径，需要 Rust、Node.js 与 Playwright。")
    backend = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-ui-accounts-") as folder, ExitStack() as stack:
        work = Path(folder)
        db = work / "cloud.db"
        server = {**os.environ, "TISHUA_CLOUD_ONLY": "1", "TISHUA_DB": str(db),
                  "TISHUA_CLOUD_TOKEN": "", "TISHUA_HOST": "127.0.0.1"}
        port = stack.enter_context(running(backend,work,server))
        remote = "http://127.0.0.1:" + str(port)
        client = client_for(work,remote)
        invite = subprocess.check_output([backend,"invite-code"],cwd=work,env=server,text=True).strip()
        pair = subprocess.check_output([backend,"pair-code"],cwd=work,env=server,text=True).strip()
        a,b = (stack.enter_context(instance(client,work,"",role)) for role in ("first","second"))
        env = {**os.environ,"NO_PROXY":"127.0.0.1,localhost","TSS_INVITE":invite,"TSS_PAIR":pair}
        subprocess.run(["node",str(ROOT/"scripts"/"account_ui_test.cjs"),a,b,remote],env=env,check=True)
        # 第二台客户端已回到游客状态。直接核查临时库，确保隐藏副本时没有删除原题或改写来源。
        with closing(sqlite3.connect((work / "second.db").as_uri() + "?mode=ro", uri=True)) as local:
            assert local.execute("SELECT uid FROM study_current WHERE singleton=1").fetchone() == (0,)
            copies = local.execute("""
                SELECT b.source, j.source_type, b.share_code, COUNT(q.id)
                FROM banks b LEFT JOIN import_jobs j ON j.bank_id=b.id AND j.status='done'
                LEFT JOIN questions q ON q.bank_id=b.id AND q.import_batch_id=j.id
                WHERE b.source IN ('cloud','plaza')
                GROUP BY b.id, j.id ORDER BY b.source
            """).fetchall()
            assert copies == [("cloud", "cloud", None, 3), ("plaza", "plaza", None, 3)], copies
        with closing(sqlite3.connect(db)) as con:
            for table in ("cloud_accounts","cloud_invites","cloud_banks","cloud_devices"):
                assert con.execute("SELECT COUNT(*) FROM " + table).fetchone()[0] == 0, table
            assert con.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        print("退出后广场与私有副本各保留 3 题，来源、导入批次、分享状态和云端清理核验通过")


if __name__ == "__main__":
    main()
