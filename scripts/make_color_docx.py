#!/usr/bin/env python3
"""生成样例：示例题库_颜色标记.docx
- 判断题的答案用红色 √ / × 写在题干括号里（没有「答案：」行）
- 填空题：一处用带下划线的文字当答案；一处用高亮的文字当答案；一处用高亮的空格当空位、答案用红字写在「答案：」后面
- 选择题的答案用红色 / 黄色高亮 / 蓝色标出
- 用「第X章」标题分段
"""
import sys
from docx import Document
from docx.shared import RGBColor
from docx.enum.text import WD_COLOR_INDEX

OUT = sys.argv[1] if len(sys.argv) > 1 else "示例题库_颜色标记.docx"
RED = "FF0000"
BLUE = "0070C0"


def add(doc, runs, style=None, bold=False):
    p = doc.add_paragraph(style=style)
    for item in runs:
        text, st = (item, {}) if isinstance(item, str) else item
        r = p.add_run(text)
        if st.get("color"):
            r.font.color.rgb = RGBColor.from_string(st["color"])
        if st.get("underline"):
            r.font.underline = True
        if st.get("highlight"):
            r.font.highlight_color = WD_COLOR_INDEX.YELLOW
        if st.get("bold") or bold:
            r.font.bold = True
    return p


def main():
    doc = Document()
    add(doc, ["行测常识 · 颜色标记版题库"], bold=True)
    add(doc, ["（说明：红色 / 高亮 / 彩色文字是答案，带下划线或高亮的文字、空格是填空的答案与空位）"])

    add(doc, ["第一章 判断与填空"], bold=True)
    add(doc, ["1. 判断：光年是时间单位。（", ("×", {"color": RED}), "）"])
    add(doc, ["解析：光年是长度单位，指光在真空中一年内传播的距离。"])
    add(doc, ["2. 判断：地球是太阳系中体积最大的行星。（", ("×", {"color": RED}), "）"])
    add(doc, ["解析：木星是太阳系中体积最大的行星。"])
    add(doc, ["3. 判断：《义勇军进行曲》是中华人民共和国国歌。（", ("√", {"color": RED}), "）"])
    add(doc, ["解析：1949 年被确定为代国歌，2004 年正式写入宪法。"])

    add(doc, ["第二章 文史常识"], bold=True)
    add(doc, ["4. 我国现存最早的一部完整的农书是《", ("齐民要术", {"underline": True}), "》。"])
    add(doc, ["解析：北魏贾思勰所著。"])
    add(doc, ["5. 被称为“诗仙”的唐代诗人是", ("李白", {"highlight": True}), "。"])
    add(doc, ["解析：李白字太白，号青莲居士，人称“诗仙”。"])
    add(doc, ["6. 被称为“诗圣”的唐代诗人是", ("        ", {"highlight": True}), "。"])
    add(doc, ["答案：", ("杜甫", {"color": RED})])
    add(doc, ["解析：杜甫字子美，人称“诗圣”。"])

    add(doc, ["第三章 文学常识"], bold=True)
    add(doc, ["7. 下列属于唐代诗人的有（ ）"])
    add(doc, ["A. 李白"])
    add(doc, ["B. 杜甫"])
    add(doc, ["C. 苏轼"])
    add(doc, ["D. 白居易"])
    add(doc, ["答案：", ("A、B、D", {"color": RED})])
    add(doc, ["解析：苏轼是宋代文学家。"])
    add(doc, ["8. 下列城市中，位于长江入海口的是（ ）"])
    add(doc, ["A. 南京"])
    add(doc, ["B. 武汉"])
    add(doc, ["C. 上海"])
    add(doc, ["D. 重庆"])
    add(doc, ["答案：", ("C", {"highlight": True})])
    add(doc, ["解析：上海位于长江入海口。"])
    add(doc, ["9. 下列属于可再生能源的是（ ）"])
    add(doc, ["A. 煤炭"])
    add(doc, ["B. 石油"])
    add(doc, ["C. 风能"])
    add(doc, ["D. 天然气"])
    add(doc, ["答案：", ("C", {"color": BLUE})])
    add(doc, ["解析：风能可以持续利用，属于可再生能源。"])

    doc.save(OUT)
    print("saved", OUT)


if __name__ == "__main__":
    main()
