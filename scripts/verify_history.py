#!/usr/bin/env python3
"""独立核验《分章自测题库（答案随题版）》的 Word 原文和导入预览。

只读取本地 DOCX 和可选的接口 JSON，不连接服务或数据库。
在 mvp 目录下运行：
    python scripts/verify_history.py "原文.docx" [--preview "接口响应.json"]
"""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import dataclass
import json
import re
import sys
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
EXPECTED_TOTAL = 1834
CHAPTERS = ["导言"] + [f"第{x}章" for x in "一二三四五六七八九十"]
TYPE_MAP = {"单选题": "single", "多选题": "multiple", "填空题": "fill", "判断题": "judge"}
MAX_SAMPLES = 8


class VerificationError(Exception):
    """原文结构或接口响应不符合本题库的核验条件。"""


@dataclass
class ReferenceRow:
    # row 是核验时按文档顺序生成的题号；source_row 是抽取文本的原始行号。
    row: int
    source_row: int
    chapter: str
    raw_type: str
    qtype: str
    stem: str
    options: list[tuple[str, str]]
    answer: str
    original_number: int


def apply_run_properties(properties: dict, run_properties: ET.Element | None) -> None:
    if run_properties is None:
        return
    bold = run_properties.find(W + "b")
    if bold is not None:
        properties["bold"] = bold.get(W + "val", "1").lower() not in {"0", "false", "off", "no"}
    color = run_properties.find(W + "color")
    if color is not None:
        properties["color"] = color.get(W + "val", "")


def is_blue_bold(properties: dict) -> bool:
    color = properties.get("color", "")
    if not properties.get("bold") or not re.fullmatch(r"[0-9A-Fa-f]{6}", color):
        return False
    red, green, blue = (int(color[i : i + 2], 16) for i in (0, 2, 4))
    return blue > green and blue > red


class WordStyles:
    def __init__(self, root: ET.Element):
        self.styles = {s.get(W + "styleId"): s for s in root.findall(W + "style")}
        self.names = {}
        for style_id, style in self.styles.items():
            name = style.find(W + "name")
            if name is not None:
                self.names[name.get(W + "val", "")] = style_id
        self.defaults = {}
        defaults = root.find(f"{W}docDefaults/{W}rPrDefault/{W}rPr")
        apply_run_properties(self.defaults, defaults)
        for name in ("heading 1", "heading 2", "题干", "选项", "题库说明", "题库链接", "随题答案"):
            if name not in self.names:
                raise VerificationError(f"Word 缺少必需的样式：{name}")
        answer_properties = self.defaults.copy()
        self.apply_style(answer_properties, self.names["随题答案"])
        if not is_blue_bold(answer_properties):
            raise VerificationError("Word 的“随题答案”样式不是蓝色加粗，无法可靠提取答案")

    def apply_style(self, properties: dict, style_id: str | None, seen: set | None = None) -> None:
        if not style_id or style_id not in self.styles:
            return
        seen = set() if seen is None else seen
        if style_id in seen:
            raise VerificationError(f"Word 样式继承存在循环：{style_id}")
        seen.add(style_id)
        style = self.styles[style_id]
        parent = style.find(W + "basedOn")
        if parent is not None:
            self.apply_style(properties, parent.get(W + "val"), seen)
        apply_run_properties(properties, style.find(W + "rPr"))

    def paragraph_name(self, paragraph: ET.Element) -> str:
        style = paragraph.find(f"{W}pPr/{W}pStyle")
        style_id = style.get(W + "val") if style is not None else None
        for name, value in self.names.items():
            if value == style_id:
                return name
        return ""

    def segments(self, paragraph: ET.Element) -> list[tuple[str, bool]]:
        paragraph_style = paragraph.find(f"{W}pPr/{W}pStyle")
        base = self.defaults.copy()
        self.apply_style(base, paragraph_style.get(W + "val") if paragraph_style is not None else None)
        apply_run_properties(base, paragraph.find(f"{W}pPr/{W}rPr"))
        segments = []
        for run in paragraph.iter(W + "r"):
            props = base.copy()
            run_pr = run.find(W + "rPr")
            run_style = run_pr.find(W + "rStyle") if run_pr is not None else None
            self.apply_style(props, run_style.get(W + "val") if run_style is not None else None)
            apply_run_properties(props, run_pr)
            text_parts = []
            for node in run.iter():
                if node.tag == W + "t":
                    text_parts.append(node.text or "")
                elif node.tag == W + "tab":
                    text_parts.append("\t")
                elif node.tag in (W + "br", W + "cr"):
                    text_parts.append("\n")
                elif node.tag == W + "noBreakHyphen":
                    text_parts.append("\u2011")
                elif node.tag == W + "softHyphen":
                    text_parts.append("\u00ad")
            text = "".join(text_parts)
            if not text:
                continue
            marked = is_blue_bold(props)
            if segments and segments[-1][1] == marked:
                segments[-1] = (segments[-1][0] + text, marked)
            else:
                segments.append((text, marked))
        return segments


def remove_number(segments: list[tuple[str, bool]], expected: int) -> list[tuple[str, bool]]:
    text = "".join(part for part, _ in segments)
    match = re.match(r"^\s*(\d+)[.．、]\s*", text)
    if not match or int(match.group(1)) != expected:
        raise VerificationError(f"原文题号不连续，预期本节第 {expected} 题：{text[:80]}")
    remaining = match.end()
    out = []
    for part, marked in segments:
        if remaining >= len(part):
            remaining -= len(part)
        else:
            out.append((part[remaining:], marked))
            remaining = 0
    return out


def parse_option_paragraph(segments: list[tuple[str, bool]]) -> list[tuple[str, str, bool]]:
    chars = [(char, marked) for text, marked in segments for char in text]
    text = "".join(char for char, _ in chars)
    result = []
    start = 0
    for fragment in text.split("\t"):
        if fragment.strip():
            match = re.fullmatch(r"\s*([A-D])[.．、]\s*(.*?)\s*", fragment, re.DOTALL)
            if not match or not match.group(2):
                raise VerificationError(f"无法识别原文选项：{fragment[:100]}")
            key, value = match.group(1), match.group(2)
            result.append((key, value, chars[start + match.start(1)][1]))
        start += len(fragment) + 1
    return result


def parse_fill(segments: list[tuple[str, bool]]) -> tuple[str, str]:
    stem_parts = []
    answers: list[list[str]] = []
    notes: list[str] = []
    for text, marked in segments:
        if not marked:
            stem_parts.append(text)
            continue
        # “也可填”是标准答案的别名，不是题干，也不是另一个空。
        pieces = re.split(r"(【也可填\s*[^】]+】)", text)
        for piece in pieces:
            if not piece:
                continue
            note = re.fullmatch(r"【也可填\s*([^】]+)】", piece)
            if note:
                notes.append(note.group(1).strip())
            elif piece.strip():
                answers.append([piece.strip()])
                stem_parts.append("____")
    if not answers or any(not alias for alias in notes):
        raise VerificationError("填空题缺少蓝色加粗答案或别名为空")
    if notes:
        if len(answers) != 1:
            raise VerificationError("多空题的“也可填”无法确定对应位置")
        answers[0].extend(notes)
    return "".join(stem_parts).strip(), ";".join("|".join(group) for group in answers)


def finalize_question(raw: dict, index: int) -> ReferenceRow:
    chapter, raw_type, segments = raw["chapter"], raw["raw_type"], raw["segments"]
    where = f"{chapter} {raw_type}原题号 {raw['number']}"
    qtype = TYPE_MAP[raw_type]
    options = raw["options"]
    marked = "".join(text for text, is_answer in segments if is_answer).strip()
    if qtype in ("single", "multiple"):
        if [key for key, _, _ in options] != list("ABCD"):
            raise VerificationError(f"{where} 的选项不是按 A、B、C、D 排列")
        selected = "".join(key for key, _, blue in options if blue)
        if (qtype == "single" and len(selected) != 1) or (qtype == "multiple" and len(selected) < 2):
            raise VerificationError(f"{where} 的蓝色加粗选项数量与原始题型不符")
        # 原文第七章单选题第 72 题使用 ①② 填入两个括号，其蓝色选项仍是 A。
        if re.fullmatch(r"[A-D]+", marked):
            agrees = marked == selected
        else:
            agrees = qtype == "single" and any(
                key == selected and compact_text(text) == compact_text(marked)
                for key, text, _ in options
            )
        if not agrees:
            raise VerificationError(f"{where} 的题干答案与蓝色选项不一致：{marked!r} / {selected!r}")
        stem = "".join(text for text, blue in segments if not blue).strip()
        answer = ",".join(selected)
    elif qtype == "judge":
        if options or marked not in ("【对】", "【错】"):
            raise VerificationError(f"{where} 的判断答案或选项格式异常：{marked!r}")
        stem = "".join(text for text, blue in segments if not blue).strip()
        answer = marked[1:-1]
    else:
        if options:
            raise VerificationError(f"{where} 不应包含选项")
        stem, answer = parse_fill(segments)
    if not stem:
        raise VerificationError(f"{where} 的题干为空")
    return ReferenceRow(index, raw["source_row"], chapter, raw_type, qtype, stem,
                        [(key, text) for key, text, _ in options], answer, raw["number"])


def read_reference(path: str | Path) -> list[ReferenceRow]:
    with ZipFile(path) as archive:
        document = ET.fromstring(archive.read("word/document.xml"))
        styles = WordStyles(ET.fromstring(archive.read("word/styles.xml")))
    body = document.find(W + "body")
    if body is None:
        raise VerificationError("Word 缺少正文")

    rows = []
    current = None
    chapter = ""
    raw_type = ""
    chapters_seen = []
    types_seen = []
    section_expected = 0
    section_actual = 0
    chapter_expected = None
    chapter_actual = 0
    source_line = 0

    def finish_question() -> None:
        nonlocal current
        if current is not None:
            rows.append(finalize_question(current, len(rows) + 1))
            current = None

    def finish_section() -> None:
        if raw_type and section_actual != section_expected:
            raise VerificationError(f"{chapter} {raw_type} 声明 {section_expected} 题，实际 {section_actual} 题")

    def finish_chapter() -> None:
        if chapter:
            if types_seen != list(TYPE_MAP):
                raise VerificationError(f"{chapter} 的原始题型或题型顺序不完整：{types_seen}")
            if chapter_expected is None or chapter_actual != chapter_expected:
                raise VerificationError(f"{chapter} 声明 {chapter_expected} 题，实际 {chapter_actual} 题")

    for paragraph in body:
        if paragraph.tag == W + "sectPr":
            continue
        if paragraph.tag != W + "p":
            raise VerificationError("Word 正文包含非段落内容，不能保证没有漏题")
        style = styles.paragraph_name(paragraph)
        segments = styles.segments(paragraph)
        text = "".join(part for part, _ in segments).strip()
        # 接口的 row 指向抽取后的原始文本行，空段落不会输出；它不是题号。
        paragraph_line = source_line + 1
        if text:
            source_line += len(text.splitlines())
        if style == "heading 1":
            finish_question()
            finish_section()
            finish_chapter()
            chapter = text
            chapters_seen.append(chapter)
            if len(chapters_seen) > len(CHAPTERS) or chapter != CHAPTERS[len(chapters_seen) - 1]:
                raise VerificationError(f"原文章节或顺序异常：{chapter}")
            raw_type = ""
            types_seen = []
            chapter_expected = None
            chapter_actual = 0
            section_expected = section_actual = 0
        elif style == "题库说明" and chapter:
            match = re.fullmatch(r"共\s*(\d+)\s*道题，按学习通自测页面的原题号排列。", text)
            if not match or chapter_expected is not None or raw_type:
                raise VerificationError(f"{chapter} 的题数说明异常：{text}")
            chapter_expected = int(match.group(1))
        elif style == "heading 2":
            finish_question()
            finish_section()
            match = re.fullmatch(r"[一二三四]\s*(单选题|多选题|填空题|判断题)\s*(\d+)\s*题", text)
            if not chapter or not match:
                raise VerificationError(f"无法识别原文题型标题：{text}")
            raw_type = match.group(1)
            types_seen.append(raw_type)
            if types_seen != list(TYPE_MAP)[: len(types_seen)]:
                raise VerificationError(f"{chapter} 的原始题型顺序异常：{types_seen}")
            section_expected = int(match.group(2))
            section_actual = 0
        elif style == "题干":
            finish_question()
            if not chapter or not raw_type:
                raise VerificationError(f"题干缺少章节或原始题型：{text[:80]}")
            section_actual += 1
            chapter_actual += 1
            current = {"chapter": chapter, "raw_type": raw_type, "number": section_actual,
                       "source_row": paragraph_line,
                       "segments": remove_number(segments, section_actual), "options": []}
        elif style == "选项":
            if current is None:
                raise VerificationError(f"选项前没有题干：{text[:80]}")
            current["options"].extend(parse_option_paragraph(segments))
        elif chapter and text and style != "题库链接":
            raise VerificationError(f"{chapter} 存在无法识别的正文段落（样式 {style!r}）：{text[:80]}")
    finish_question()
    finish_section()
    finish_chapter()
    if chapters_seen != CHAPTERS:
        raise VerificationError(f"原文章节不完整：{chapters_seen}")
    if len(rows) != EXPECTED_TOTAL:
        raise VerificationError(f"原文应有 {EXPECTED_TOTAL} 题，实际提取 {len(rows)} 题")
    return rows


def compact_text(value: str) -> str:
    return "".join(value.split())


def normalize_stem(value: str) -> str:
    """只忽略空白和空位的写法，不忽略普通文字与标点。"""
    value = compact_text(value)
    empty = r"(?:[_＿﹍﹏—–－\-…·•]*|填空|空|blank)"
    value = re.sub(r"(?:\(" + empty + r"\)|（" + empty + r"）|\[" + empty + r"\]|【" + empty + r"】)",
                   "\0", value, flags=re.IGNORECASE)
    value = re.sub(r"[_＿﹍﹏]{1,}", "\0", value)
    return value


def normalize_qtype(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    value = compact_text(value).lower()
    aliases = {"单选": "single", "单项选择": "single", "单项选择题": "single",
               "多选": "multiple", "多项选择": "multiple", "多项选择题": "multiple",
               "填空": "fill", "判断": "judge"}
    return TYPE_MAP.get(value, aliases.get(value, value))


def normalize_answer(qtype: str, value: object):
    if not isinstance(value, str):
        return None
    value = compact_text(value)
    if qtype in ("single", "multiple"):
        if not re.fullmatch(r"[A-Da-d,，、;；/\s]+", value):
            return None
        letters = re.sub(r"[,，、;；/\s]", "", value).upper()
        if len(set(letters)) != len(letters):
            return None
        return tuple(sorted(letters))
    if qtype == "judge":
        return {"对": "对", "正确": "对", "√": "对", "✓": "对", "true": "对",
                "错": "错", "错误": "错", "×": "错", "✗": "错", "false": "错"}.get(value.lower())
    # 分号分隔不同的空，竖线分隔同一空的可接受答案。
    groups = []
    for blank in value.split(";"):
        alternatives = blank.replace("｜", "|").split("|")
        if any(not alternative for alternative in alternatives) or len(set(alternatives)) != len(alternatives):
            return None
        groups.append(tuple(sorted(alternatives)))
    return tuple(groups)


def normalize_options(value: object):
    if not isinstance(value, list):
        return None
    options = []
    for option in value:
        if not isinstance(option, dict) or not isinstance(option.get("key"), str) or not isinstance(option.get("text"), str):
            return None
        options.append((compact_text(option["key"]), compact_text(option["text"])))
    return options


def compare_rows(reference: list[ReferenceRow], preview_rows: list) -> tuple[Counter, list]:
    differences = Counter()
    samples = []

    def add(field, number, expected, actual):
        differences[field] += 1
        if len(samples) < MAX_SAMPLES:
            samples.append((number, field, expected, actual))

    if len(preview_rows) != len(reference):
        add("题数", 0, len(reference), len(preview_rows))
    for expected, actual in zip(reference, preview_rows):
        if not isinstance(actual, dict):
            add("行格式", expected.row, "JSON 对象", actual)
            continue
        number = actual.get("row")
        if not isinstance(number, int) or isinstance(number, bool) or number != expected.source_row:
            add("原文行号", expected.row, expected.source_row, number)
        if normalize_qtype(actual.get("qtype")) != expected.qtype:
            add("题型", expected.row, expected.raw_type, actual.get("qtype"))
        raw_type = actual.get("raw_type")
        if raw_type not in (None, "") and normalize_qtype(raw_type) != expected.qtype:
            add("原始题型", expected.row, expected.raw_type, raw_type)
        chapter = actual.get("chapter")
        if not isinstance(chapter, str) or compact_text(chapter) != compact_text(expected.chapter):
            add("章节", expected.row, expected.chapter, chapter)
        stem = actual.get("stem")
        if not isinstance(stem, str) or normalize_stem(stem) != normalize_stem(expected.stem):
            add("题干", expected.row, expected.stem, stem)
        expected_options = [(key, compact_text(text)) for key, text in expected.options]
        actual_options = normalize_options(actual.get("options"))
        if actual_options != expected_options:
            add("选项", expected.row, expected.options, actual.get("options"))
        expected_answer = normalize_answer(expected.qtype, expected.answer)
        actual_answer = normalize_answer(expected.qtype, actual.get("answer"))
        if expected_answer is None or actual_answer != expected_answer:
            add("答案", expected.row, expected.answer, actual.get("answer"))
        if actual.get("status") == "error":
            add("预检状态", expected.row, "可导入", actual.get("errors", "error"))
    return differences, samples


def read_preview(path: str | Path) -> list:
    with open(path, encoding="utf-8-sig") as file:
        payload = json.load(file)
    if not isinstance(payload, dict) or not isinstance(payload.get("rule_preview"), dict):
        raise VerificationError("JSON 中缺少 rule_preview 对象")
    rows = payload["rule_preview"].get("rows")
    if not isinstance(rows, list):
        raise VerificationError("JSON 中的 rule_preview.rows 不是数组")
    return rows


def show_value(value: object, limit: int = 160) -> str:
    shown = repr(value)
    return shown if len(shown) <= limit else shown[: limit - 1] + "…"


def main() -> int:
    parser = argparse.ArgumentParser(description="按 Word 原文核验 1834 道历史题，可选对比接口预览 JSON。")
    parser.add_argument("docx", help="原始 DOCX 文件路径，只读")
    parser.add_argument("--preview", help="/api/import/extract 的 JSON 响应路径，只读")
    args = parser.parse_args()
    try:
        reference = read_reference(args.docx)
        chapters = Counter(row.chapter for row in reference)
        types = Counter(row.raw_type for row in reference)
        print(f"原文：{len(reference)} 题；" + "，".join(f"{name} {types[name]}" for name in TYPE_MAP))
        print("章节：" + "，".join(f"{name} {chapters[name]}" for name in CHAPTERS))
        if not args.preview:
            print("原文结构和题数检查通过。")
            return 0
        preview_rows = read_preview(args.preview)
        differences, samples = compare_rows(reference, preview_rows)
        if not differences:
            print(f"预览核验通过：{len(preview_rows)} 题的顺序、原文行号、题型、章节、题干、选项和答案均一致。")
            return 0
        print("预览核验失败：" + "，".join(f"{field} {count} 处" for field, count in differences.items()))
        print(f"差异样例（最多 {MAX_SAMPLES} 项）：")
        for number, field, expected, actual in samples:
            location = f"第 {number} 题" if number else "总体"
            print(f"  {location} {field}：原文 {show_value(expected)}；预览 {show_value(actual)}")
        return 1
    except (OSError, BadZipFile, KeyError, ET.ParseError, UnicodeError, json.JSONDecodeError, VerificationError) as exc:
        print(f"核验失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    # Windows 重定向时也用 UTF-8 输出中文诊断。
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    raise SystemExit(main())
