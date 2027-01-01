"""发布版本一致性与强制升级测试。只使用内存和临时目录中的合成文件。"""
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch
import zipfile


spec = importlib.util.spec_from_file_location("release", Path(__file__).resolve().parents[1] / "deploy" / "release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

INFO = {"version": "2.0.0", "code": 16, "notes": ["更新说明"]}
SERVICE = b"tishuashua-2.0.0\x00TSS-RELEASE:2.0.0:16;"


def manifest(version="2.0.0", code=16, utf8=True, major=0, namespace=True, tag=3):
    """构造 Android 二进制 XML 的字符串池、命名空间和根元素。"""
    strings = ["manifest", "http://schemas.android.com/apk/res/android", "android",
               "versionCode", "versionName", "versionCodeMajor", version, "package", "com.tishuashua.app"]
    offsets, values = bytearray(), bytearray()
    for text in strings:
        offsets.extend(struct.pack("<I", len(values)))
        if utf8:
            data = text.encode("utf8")
            values.extend(bytes([len(text), len(data)]) + data + b"\0")
        else:
            values.extend(struct.pack("<H", len(text)) + text.encode("utf-16-le") + b"\0\0")
    values.extend(bytes(-len(values) % 4))
    pool = struct.pack("<HH6I", 1, 28, 28 + len(offsets) + len(values), len(strings), 0,
                       0x100 if utf8 else 0, 28 + len(offsets), 0) + offsets + values
    empty = 0xffffffff
    ns = 1 if namespace else empty

    def node(kind, data):
        return struct.pack("<HHIII", kind, 16, 16 + len(data), 1, empty) + data

    def attr(space, key, kind, value):
        return struct.pack("<IIIHBBI", space, key, empty, 8, 0, kind, value)

    attrs = attr(ns, 3, 0x10, code) + attr(ns, 4, tag, 6) + attr(empty, 7, 3, 8)
    if major:
        attrs += attr(ns, 5, 0x11, major)
    root = struct.pack("<II6H", empty, 0, 20, 20, len(attrs) // 20, 0, 0, 0)
    pair = struct.pack("<II", 2, 1)
    chunks = (pool + node(0x100, pair) + node(0x102, root + attrs)
              + node(0x103, struct.pack("<II", empty, 0)) + node(0x101, pair))
    return struct.pack("<HHI", 3, 8, 8 + len(chunks)) + chunks


def package_file(xml=None, android=SERVICE):
    apk = io.BytesIO()
    with zipfile.ZipFile(apk, "w") as package:
        package.writestr("AndroidManifest.xml", manifest() if xml is None else xml)
        package.writestr("classes.dex", b"2.0.0")
        package.writestr("lib/arm64-v8a/libtishuashua.so", android)
    return apk


class ReleaseTest(unittest.TestCase):
    def test_matching_versions(self):
        for utf8 in (True, False):
            with self.subTest(utf8=utf8):
                xml = manifest(utf8=utf8)
                self.assertEqual(release.manifest_version(xml), ("2.0.0", 16))
                release.verify_versions(INFO, package_file(xml))

    def test_rejects_wrong_android_versions(self):
        for options in ({"code": 7}, {"version": "2.0.1"}, {"major": 1}):
            with self.subTest(**options), self.assertRaisesRegex(SystemExit, "APK 实际版本"):
                release.verify_versions(INFO, package_file(manifest(**options)))

    def test_rejects_unknown_or_truncated_manifests(self):
        for xml in (b"", b"<manifest/>", manifest()[:-1], manifest(namespace=False),
                    manifest(tag=1), struct.pack("<HHIHHI", 3, 8, 16, 1, 8, 0)):
            with self.subTest(size=len(xml)), self.assertRaises(SystemExit):
                release.manifest_version(xml)

    def test_rejects_old_mixed_and_partial_markers(self):
        for invalid in (SERVICE.replace(b":16;", b":160;"), SERVICE.replace(b":2.0.0:", b":0.8.3:"),
                        SERVICE[:-1], SERVICE+b"TSS-RELEASE:2.0.0:15;", b"tishuashua-2.0.0"):
            with self.subTest(binary=invalid), self.assertRaisesRegex(SystemExit, "内置版本"):
                release.verify_versions(INFO, package_file(android=invalid))

    def test_prepare_rejects_relabelled_packages_before_writing(self):
        args = SimpleNamespace(notes=MagicMock(), dist=MagicMock(), out=MagicMock(), notify=False)
        args.notes.read_text.return_value = json.dumps(dict(INFO, code=17))
        args.dist.__truediv__.return_value = package_file()
        with self.assertRaisesRegex(SystemExit, "APK 实际版本"):
            release.prepare(args)
        args.out.mkdir.assert_not_called()

    def test_activate_rechecks_even_when_checksums_match(self):
        # 模拟准备完成后仅清单 code 被改动，发布目标没有任何真实路径。
        apk = package_file()
        artifact = {"bytes": 123, "sha256": "a" * 64}
        info = dict(INFO, code=17, published="2026-12-27", notify=False, android=artifact)
        manifest_file = MagicMock()
        manifest_file.read_bytes.return_value = json.dumps(info).encode()
        args = SimpleNamespace(source=MagicMock(), root=MagicMock())
        args.source.resolve.return_value.__truediv__.side_effect = {
            "release.json": manifest_file, "android.apk": apk
        }.__getitem__
        with patch.object(release, "metadata", return_value=artifact), self.assertRaisesRegex(SystemExit, "APK 实际版本"):
            release.activate(args)
        self.assertFalse(args.root.mock_calls)


class ReleasePolicyTest(unittest.TestCase):
    """从合成 APK 开始，核对准备、激活及同版本调整。"""
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="tss-policy-")
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        dist = base / "dist"
        dist.mkdir()
        apk = package_file()
        (dist / "题刷刷-v2.0.0.apk").write_bytes(apk.getvalue())
        self.notes = base / "notes.json"
        self.build = SimpleNamespace(notes=self.notes, dist=dist, out=base / "staged", notify=False)
        self.publish = SimpleNamespace(source=self.build.out, root=base / "published")
        self.manifest = self.build.out / "release.json"
        self.latest = self.publish.root / release.LATEST
        self.binaries = self.publish.root / str(INFO["code"])
        self.enterContext(redirect_stdout(io.StringIO()))

    def prepare(self, **values):
        self.notes.write_text(json.dumps(dict(INFO, **values)), encoding="utf8")
        release.prepare(self.build)
        return json.loads(self.manifest.read_bytes())

    def activate(self, **values):
        if values:
            raw = dict(json.loads(self.manifest.read_bytes()), **values)
            self.manifest.write_text(json.dumps(raw), encoding="utf8")
        release.activate(self.publish)
        return json.loads(self.latest.read_bytes())

    def test_optional_notice_keeps_original_bytes(self):
        self.assertEqual(release.validate(INFO), 0)
        staged = self.prepare()
        self.assertNotIn("min_code", staged)
        self.assertFalse(staged["notify"])
        self.assertEqual(staged, self.activate())
        self.assertEqual(self.manifest.read_bytes(), self.latest.read_bytes())
        self.activate(notify=True)
        self.assertEqual(self.manifest.read_bytes(), self.latest.read_bytes())

    def test_only_android_is_changed(self):
        root=self.publish.root
        root.mkdir()
        legacy = {"latest.json":b'{"code":15}',"rollout.json":b'{"min_code":15}'}
        for name,content in legacy.items():
            (root/name).write_bytes(content)
        result=self.prepare(min_code=16)
        self.assertTrue(result["notify"])
        self.assertNotIn("windows",result)
        self.assertEqual(result,self.activate())
        self.assertEqual([p.name for p in self.binaries.iterdir()],["android.apk"])
        for name,content in legacy.items():
            self.assertEqual((root/name).read_bytes(),content)
        with self.assertRaisesRegex(SystemExit,"清单字段"):
            self.activate(windows=result["android"])

    def test_retired_codes_are_rejected(self):
        for value in (1,8,15):
            with self.assertRaisesRegex(SystemExit,"版本编码"):
                self.prepare(code=value)
            self.assertFalse(self.build.out.exists())

    def test_positive_threshold_forces_notification_during_both_phases(self):
        staged = self.prepare(min_code=1)
        self.assertTrue(staged["notify"])
        self.assertEqual(staged, self.activate())
        activated = self.activate(min_code=INFO["code"], notify=False)
        self.assertEqual(activated["min_code"], INFO["code"])
        self.assertTrue(activated["notify"])
        self.assertFalse(json.loads(self.manifest.read_bytes())["notify"])

    def test_invalid_threshold_is_rejected_before_any_write(self):
        invalid = (None, True, False, -1, INFO["code"]+1, 3.0, "0", [], {})
        for value in invalid:
            with self.subTest(phase="prepare", value=value), self.assertRaisesRegex(SystemExit, "min_code"):
                self.prepare(min_code=value)
            self.assertFalse(self.build.out.exists())
        self.prepare(min_code=0)
        for value in invalid:
            with self.subTest(phase="activate", value=value), self.assertRaisesRegex(SystemExit, "min_code"):
                self.activate(min_code=value)
            self.assertFalse(self.publish.root.exists())

    def test_same_code_can_explicitly_withdraw_mandate_without_replacing_binaries(self):
        legacy = self.prepare()
        self.activate(min_code=INFO["code"])
        original = self.latest.read_bytes()
        self.manifest.write_text(json.dumps(legacy), encoding="utf8")
        with self.assertRaisesRegex(SystemExit, "min_code=0"):
            self.activate()
        self.assertEqual(self.latest.read_bytes(), original)
        with patch.object(release.shutil, "copyfile", side_effect=AssertionError("不应重写已有安装包")):
            withdrawn = self.activate(min_code=0, notify=False)
        self.assertFalse(withdrawn["notify"])
        self.assertEqual(withdrawn["min_code"], 0)
        for key, name in release.FILES.items():
            self.assertEqual(release.metadata(self.binaries / name), legacy[key])

    def test_same_code_cannot_change_apk_when_withdrawing(self):
        previous = self.prepare(min_code=INFO["code"])
        self.activate()
        original = self.latest.read_bytes()
        for key, name in release.FILES.items():
            artifact = self.build.out / name
            content = artifact.read_bytes()
            # 保留原始版本标记并更新清单中的校验值，仍然必须拒绝改包。
            with zipfile.ZipFile(artifact, "a") as archive:
                archive.writestr("assets/test.txt", "changed")
            self.manifest.write_bytes(original)
            with self.subTest(platform=key), self.assertRaisesRegex(SystemExit, "同一版本编码"):
                self.activate(min_code=0, **{key: release.metadata(artifact)})
            self.assertEqual(self.latest.read_bytes(), original)
            self.assertEqual(release.metadata(self.binaries / name), previous[key])
            artifact.write_bytes(content)


if __name__ == "__main__":
    unittest.main()
