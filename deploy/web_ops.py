"""题刷刷云服务的本地运维助手。仅供服务进程使用，路径由服务配置决定。

调用方式为 python3 -I web_ops.py status、daily、manual 或 verify。
不接受文件名、SQL、Shell 命令、任意目录、下载或还原请求。
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import sqlite3
import stat
import sys
import time
from contextlib import closing, contextmanager

MIB = 1024 * 1024
# 每种备份分别保留，连续手动操作不会挤掉历史日期。
KEEP = {"auto": 7, "manual": 3}
RESERVE = 256 * MIB
DUE = 3 * 3600 + 15 * 60
TOKEN = re.compile(r"[a-f0-9]{16}")
SNAP = re.compile(r"snap-(auto|manual)-([0-9]{10})-([a-f0-9]{16})\.json")
STAGE = re.compile(r"\.pending-[a-f0-9]{16}(?:\.db(?:-journal|-wal|-shm)?|\.json)")
REASONS = {"ok", "busy", "space", "source", "failed", "missing",
           "integrity", "changed", "storage", "timeout", "retention"}


class Problem(Exception):
    """只向控制台返回预设原因，绝不回显本地文件路径或 SQLite 错误。"""


def number(n):
    return type(n) is int and 0 <= n < (1 << 52)


def regular(file):
    try:
        m = file.lstat()
        return stat.S_ISREG(m.st_mode) and m.st_nlink == 1
    except OSError:
        return False


def configuration():
    source = Path(os.environ.get("TISHUA_DB", ""))
    if not source.is_absolute() or not regular(source):
        raise Problem("source")
    folder = source.parent / "web-backups"
    folder.mkdir(mode=0o700, exist_ok=True)
    obj = folder.lstat()
    if not stat.S_ISDIR(obj.st_mode):
        raise Problem("storage")
    if os.name == "posix" and (obj.st_uid != os.geteuid() or obj.st_mode & 0o077):
        raise Problem("storage")
    return source, folder


@contextmanager
def exclusive(folder):
    """服务重启和并行请求均使用同一内核锁。进程异常退出时内核会释放锁。"""
    lock = folder / "backup.lock"
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        if not regular(lock):
            raise Problem("storage")
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Problem("busy")
        yield
    finally:
        os.close(fd)


def flush_directory(folder):
    if os.name == "posix":
        fd = os.open(folder, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def save(file, data):
    stage = file.with_name(".pending-" + secrets.token_hex(8) + ".json")
    try:
        with stage.open("x", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=True, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(stage, file)
        flush_directory(file.parent)
    finally:
        if regular(stage):
            stage.unlink()


def load(file):
    if not regular(file):
        return None
    try:
        with file.open("rb") as stream:
            return json.loads(stream.read(8192))
    except (ValueError, OSError, RecursionError):
        return None


def events(folder):
    value = load(folder / "events.json")
    out = []
    for row in value[:20] if isinstance(value, list) else []:
        if (isinstance(row, dict) and number(row.get("at")) and number(row.get("duration"))
                and row.get("mode") in ("auto", "manual", "verify")
                and isinstance(row.get("result"), str) and row["result"] in REASONS
                and isinstance(row.get("ticket"), str) and TOKEN.fullmatch(row["ticket"])):
            out.append({k: row[k] for k in ("at", "duration", "mode", "result", "ticket")})
    return out


def records(folder):
    """只接受本目录中命名和元数据都符合预期的文件，绝不从元数据读取路径。"""
    out = []
    for meta in folder.glob("snap-*.json"):
        match = SNAP.fullmatch(meta.name)
        if not match:
            continue
        mode, created, ident = match.groups()
        row = load(meta)
        db = meta.with_suffix(".db")
        if not (isinstance(row, dict) and number(row.get("bytes")) and row["bytes"] > 0
                and number(row.get("checked")) and number(row.get("mtime"))
                and isinstance(row.get("sha256"), str)
                and re.fullmatch(r"[0-9a-f]{64}", row["sha256"])):
            continue
        if not regular(db):
            state = "missing"
        else:
            try:
                attrs = db.stat()
                if row["bytes"] != attrs.st_size or row["mtime"] != attrs.st_mtime_ns // 1_000_000:
                    state = "changed"
                else:
                    state = "valid" if row.get("verified") is True else "failed"
            except OSError:
                state = "missing"
        out.append({"mode": mode, "id": ident, "created": int(created), "checked": row["checked"],
                    "bytes": row["bytes"], "state": state, "meta": meta, "digest": row["sha256"],
                    "order": meta.stat().st_mtime_ns if regular(meta) else 0})
    return sorted(out, key=lambda r: (r["created"], r["order"]), reverse=True)


def begin_day(now):
    return (now + 8 * 3600) // 86400 * 86400 - 8 * 3600


def scheduled(rows, now):
    start = begin_day(now)
    done = any(r["mode"] == "auto" and r["state"] == "valid"
               and start <= r["created"] <= now for r in rows)
    return start + DUE + (86400 if done else 0)


def deadline(limit):
    if time.monotonic() > limit:
        raise Problem("timeout")


def digest(path, limit):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(256 * 1024), b""):
            deadline(limit)
            value.update(chunk)
    return value.hexdigest()


def verify_db(file, limit):
    # 快照写完后使用独立的只读连接复核，校验索引、约束与业务库身份。
    uri = file.as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True, timeout=3)) as db:
        db.execute("PRAGMA cache_size=-4096")
        db.execute("PRAGMA temp_store=FILE")
        db.set_progress_handler(lambda: int(time.monotonic() > limit), 10000)
        if db.execute("PRAGMA integrity_check(1)").fetchone() != ("ok",):
            raise Problem("integrity")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise Problem("integrity")
        if db.execute("""SELECT count(*) FROM sqlite_master WHERE type='table'
                          AND name IN ('cloud_accounts','cloud_banks','cloud_study','cloud_invite_log')""").fetchone() != (4,):
            raise Problem("source")
        if db.execute("SELECT count(*) FROM cloud_accounts WHERE role='owner'").fetchone() != (1,):
            raise Problem("source")
    deadline(limit)


def remember(file, sha, valid):
    stats = file.stat()
    save(file.with_suffix(".json"), {
        "bytes": stats.st_size, "mtime": stats.st_mtime_ns // 1_000_000, "checked": int(time.time()),
        "verified": valid, "sha256": sha,
    })


def inspect_snapshot(rows, ident, limit):
    chosen = next((r for r in rows if r["id"] == ident), None)
    if not chosen or chosen["state"] == "missing":
        raise Problem("missing")
    file = chosen["meta"].with_suffix(".db")
    if not regular(file):
        raise Problem("missing")
    if digest(file, limit) != chosen["digest"]:
        remember(file, chosen["digest"], False)
        raise Problem("changed")
    try:
        verify_db(file, limit)
    except (sqlite3.Error, Problem):
        deadline(limit)
        remember(file, chosen["digest"], False)
        raise Problem("integrity")
    remember(file, chosen["digest"], True)


def compact(folder, mode, newest):
    # 先有一份落盘且验证通过的新备份，再轮换本类旧备份。异常文件不参与清理。
    rows = [r for r in records(folder) if r["mode"] == mode and r["state"] == "valid"]
    if not any(r["id"] == newest for r in rows):
        raise Problem("retention")
    others = [r for r in rows if r["id"] != newest]
    for old in others[KEEP[mode] - 1:]:
        meta = old["meta"]
        file = meta.with_suffix(".db")
        if regular(meta) and regular(file):
            file.unlink()
            meta.unlink()
    flush_directory(folder)


def cleanup(folder):
    # 仅清理上次进程中断留下、当前已拿独占锁的专用临时文件。
    for entry in folder.glob(".pending-*"):
        if STAGE.fullmatch(entry.name) and regular(entry):
            entry.unlink()


def backup(source, folder, mode, stamp, limit):
    ident = secrets.token_hex(8)
    stage = folder / (".pending-" + ident + ".db")
    final = folder / f"snap-{mode}-{stamp}-{ident}.db"
    if final.exists() or final.is_symlink():
        raise Problem("storage")
    try:
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=3)) as live:
            live.execute("PRAGMA query_only=ON")
            live.execute("PRAGMA cache_size=-4096")
            required = live.execute("PRAGMA page_count").fetchone()[0] * live.execute("PRAGMA page_size").fetchone()[0]
            if shutil.disk_usage(folder).free < required + RESERVE:
                raise Problem("space")
            stage.touch(mode=0o600, exist_ok=False)
            with closing(sqlite3.connect(stage, timeout=3)) as target:
                target.execute("PRAGMA cache_size=-4096")
                target.execute("PRAGMA synchronous=FULL")
                def progress(_status, remaining, total):
                    deadline(limit)
                    if (total - remaining) % 2048 == 0 and shutil.disk_usage(folder).free < RESERVE:
                        raise Problem("space")
                live.backup(target, pages=128, progress=progress, sleep=0.10)
                # 即便原库使用 WAL，保存的快照也只需要一个文件。
                if target.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                    raise Problem("integrity")
        verify_db(stage, limit)
        sha = digest(stage, limit)
        with stage.open("r+b") as stream:
            os.fsync(stream.fileno())
        os.replace(stage, final)
        flush_directory(folder)
        remember(final, sha, True)
        try:
            compact(folder, mode, ident)
        except OSError:
            raise Problem("retention")
    finally:
        cleanup(folder)


def perform(source, folder, operation, ticket, ident="", now=None):
    if operation not in ("manual", "daily", "verify") or not TOKEN.fullmatch(ticket):
        raise Problem("failed")
    if operation == "verify" and not TOKEN.fullmatch(ident):
        raise Problem("missing")
    started = time.monotonic()
    stamp = int(time.time()) if now is None else now
    with exclusive(folder):
        rows = records(folder)
        if operation == "daily" and scheduled(rows, stamp) > stamp:
            return {"result": "idle"}
        mode = "auto" if operation == "daily" else operation
        result = "ok"
        try:
            cleanup(folder)
            if operation == "verify":
                inspect_snapshot(rows, ident, started + 180)
            else:
                backup(source, folder, mode, stamp, started + 180)
        except Problem as error:
            result = str(error) if str(error) in REASONS else "failed"
        except sqlite3.Error:
            result = "timeout" if time.monotonic() > started + 180 else "failed"
        except OSError:
            result = "storage"
        event = {"mode": mode, "at": stamp, "duration": round(1000 * (time.monotonic() - started)),
                 "result": result, "ticket": ticket}
        save(folder / "events.json", [event, *events(folder)[:19]])
        return {"result": result}


def cpu_ticks():
    if os.name == "nt":
        # 本机 Windows 验收没有 /proc。内核时间已包含空闲时间。
        import ctypes
        idle, kernel, user = (ctypes.c_uint64() for _ in range(3))
        if ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
            return kernel.value + user.value, idle.value
        return None
    try:
        with open("/proc/stat", "rb") as f:
            values = [int(p) for p in f.readline(1024).split()[1:9]]
        # guest 与 guest_nice 已含在 user 和 nice 中。
        return sum(values), values[3] + values[4]
    except (OSError, ValueError, IndexError):
        return None


def memory():
    if os.name == "nt":
        import ctypes
        class MemoryState(ctypes.Structure):
            _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                        ("physical", ctypes.c_uint64), ("available", ctypes.c_uint64),
                        ("other", ctypes.c_uint64 * 5)]
        state = MemoryState()
        state.length = ctypes.sizeof(state)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(state)):
            return state.physical, state.available
        return None, None
    try:
        with open("/proc/meminfo", "rb") as f:
            data = {k.rstrip(b":"): int(v) * 1024 for k, v, *_ in
                    (line.split() for line in f if line.startswith((b"MemTotal:", b"MemAvailable:")))}
        return data[b"MemTotal"], data[b"MemAvailable"]
    except (OSError, ValueError, KeyError):
        return None, None


def status(source, folder):
    now = int(time.time())
    start = cpu_ticks()
    mem, free = memory()
    disk = shutil.disk_usage(source.parent)
    wal = source.with_name(source.name + "-wal")
    try:
        wal_bytes = wal.stat().st_size
    except FileNotFoundError:
        wal_bytes = 0
    cpu = None
    if start:
        time.sleep(0.18)
        end = cpu_ticks()
        if end and end[0] > start[0]:
            pct = 100 * (1 - (end[1] - start[1]) / (end[0] - start[0]))
            cpu = round(max(0.0, min(100.0, pct)), 1)
    # 完成事件在快照落盘后写入。先取事件再列出文件，避免把旧快照列表与刚完成的事件混在一起。
    completed = events(folder)
    rows = records(folder)
    records_for_view = [{k: v[k] for k in ("mode", "created", "checked", "id", "bytes", "state")}
                        for v in rows[:30]]
    return {"available": True, "sampled": now, "cpu": cpu, "memory": mem, "available_memory": free,
            "disk": disk.total, "free": disk.free, "db": source.stat().st_size, "wal": wal_bytes,
            "snapshots": records_for_view, "events": completed, "next": scheduled(rows, now),
            "reserve": RESERVE, "keep": KEEP,
            "stored": sum(r["bytes"] for r in rows if r["state"] != "missing")}


def main():
    os.umask(0o077)
    try:
        operation = sys.argv[1] if len(sys.argv) == 2 else ""
        if operation not in ("status", "daily", "manual", "verify"):
            raise Problem("failed")
        if hasattr(signal, "alarm"):
            signal.alarm(8 if operation == "status" else 200)
        source, folder = configuration()
        if operation == "status":
            return status(source, folder)
        return perform(source, folder, operation, os.environ.get("TISHUA_OPS_TICKET", secrets.token_hex(8)),
                       os.environ.get("TISHUA_OPS_VERIFY", ""))
    except Problem as error:
        return {"result": str(error) if str(error) in REASONS else "failed"}
    except Exception:
        return {"result": "failed"}


if __name__ == "__main__":
    print(json.dumps(main(), separators=(",", ":")))
