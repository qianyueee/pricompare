"""把一票报关单据（customs.build 的结果）排成报关单、发票、装箱单、合同四张表，版式照 Zane 2026-12-10 给的模版。只用标准库。

四张表只排一次（Form），再分别出成 .xlsx（四个工作表，金额、合计、大写、跨表引用都是公式）和打印用的 HTML（一张表一页 A4），两边一样。
商品有几项就排几项；发票、装箱单、合同按模版至少留 10 / 11 / 8 行空格。公章、买方签名的图片从 Mac 的 data/assets/ 来，不进仓库。
"""
from __future__ import annotations

import datetime as dt
import html
import re
from decimal import ROUND_HALF_UP, Decimal

from customs import usd_upper
from invoice_xlsx import Sheet, Styles, col, image_size, workbook
from purchase_xlsx import PT_PER_UNIT, _lines, upper_formula

SONG, KAI, TNR = "宋体", "楷体", "Times New Roman"
INK = "FF000000"
THIN = ("thin", INK)
SEAL_PT = 121.5  # 模版里公章 162 像素
SIGN_W, SIGN_H = 107, 47  # 模版里买方签名的框
DATE_FMT = "yyyy/m/d"
PAGE_W, PAGE_H, MARGIN = 595.3, 841.9, 30  # A4，打印页边距（磅）
CSS_FONTS = {
    SONG: '"SimSun","宋体","Songti SC","STSong","Noto Serif CJK SC",serif',
    KAI: '"KaiTi","楷体","KaiTi_GB2312","Kaiti SC","STKaiti","Noto Serif CJK SC",serif',
    TNR: '"Times New Roman","Liberation Serif","SimSun","宋体","Songti SC","STSong","Noto Serif CJK SC",serif',
}


class Form:
    """一张表：格子（可以合并）、行高、图片；能出成工作表 XML，也能出成 HTML。"""

    def __init__(self, name: str, widths: list[float]):
        self.name, self.widths = name, widths
        self.boxes: list[dict] = []
        self.heights: dict[int, float] = {}
        self.pics: list[dict] = []

    def box(self, r1: int, c1: int, r2: int, c2: int, value=None, sides: str = "", formula: str | None = None, *, size=10.0, bold=False,
            h="left", v="center", font=SONG, fmt: str | None = None, wrap=True, pad=2.0) -> None:
        """sides：外框画哪几边（"lrtb" 里的字母）；pad 是 HTML 里左右留的磅数。"""
        self.boxes.append({"r1": r1, "c1": c1, "r2": r2, "c2": c2, "value": value, "formula": formula, "sides": sides, "size": size, "bold": bold,
                           "h": h, "v": v, "font": font, "fmt": fmt, "wrap": wrap, "pad": pad})

    def top(self, row: int) -> float:
        return sum(self.heights.get(r, 15.0) for r in range(1, row))

    def left(self, c: int) -> float:
        return sum(self.widths[:c]) * PT_PER_UNIT

    def pic(self, name: str, data: bytes, x: float, y: float, w: float, h: float) -> None:
        iw, ih = image_size(data)
        k = min(w / iw, h / ih)
        self.pics.append({"name": name, "data": data, "x": x + (w - iw * k) / 2, "y": y + (h - ih * k) / 2, "w": iw * k, "h": ih * k})

    @property
    def rows(self) -> int:
        return max([b["r2"] for b in self.boxes] + [*self.heights])

    # ---- Excel
    def sheet(self, st: Styles, one_page: bool) -> dict:
        sh = Sheet()
        for b in self.boxes:
            for r in range(b["r1"], b["r2"] + 1):
                for c in range(b["c1"], b["c2"] + 1):
                    edge = {k: THIN for k, on in (("l", c == b["c1"]), ("r", c == b["c2"]), ("t", r == b["r1"]), ("b", r == b["r2"])) if on and k in b["sides"]}
                    first = (r, c) == (b["r1"], b["c1"])
                    style = st.get(size=b["size"], bold=b["bold"], color=INK, border=edge or False, fmt=b["fmt"], h=b["h"], v=b["v"], font=b["font"], wrap=b["wrap"])
                    sh.put(r, c, b["value"] if first else None, style, b["formula"] if first else None)
            if (b["r1"], b["c1"]) != (b["r2"], b["c2"]):
                sh.merges.append(f"{col(b['c1'])}{b['r1']}:{col(b['c2'])}{b['r2']}")
        sh.heights = dict(self.heights)
        images = [{**p, **self._anchor(p["x"], p["y"])} for p in self.pics]
        return {"name": self.name, "xml": sh.xml(self.widths, 1 if one_page else 0, (0.4, 0.4, 0.5, 0.5), drawing=bool(images)), "images": images}

    def _anchor(self, x: float, y: float) -> dict:
        c = r = 0
        while c < len(self.widths) - 1 and x >= self.widths[c] * PT_PER_UNIT:
            x -= self.widths[c] * PT_PER_UNIT
            c += 1
        while y >= (h := self.heights.get(r + 1, 15.0)):
            y -= h
            r += 1
        return {"col": c, "row": r, "dx": x, "dy": y}

    # ---- 打印用的 HTML
    def html(self, one_page: bool, src: dict[str, str]) -> str:
        w, h = sum(self.widths) * PT_PER_UNIT, self.top(self.rows + 1)
        k = min(1.0, (PAGE_W - 2 * MARGIN) / w)
        if one_page:
            k = min(k, (PAGE_H - 2 * MARGIN - 4) / h)
        px = lambda x: f"{x * k:.2f}pt"  # noqa: E731
        at = {(b["r1"], b["c1"]): b for b in self.boxes}
        covered = {(r, c) for b in self.boxes for r in range(b["r1"], b["r2"] + 1) for c in range(b["c1"], b["c2"] + 1)}
        out = [f'<table style="width:{px(w)}"><colgroup>' + "".join(f'<col style="width:{px(x * PT_PER_UNIT)}">' for x in self.widths) + "</colgroup>"]
        for r in range(1, self.rows + 1):
            tds = []
            for c in range(len(self.widths)):
                b = at.get((r, c))
                if b is None:
                    if (r, c) not in covered:
                        tds.append("<td></td>")
                    continue
                span = "".join(f' {n}="{x}"' for n, x in (("rowspan", b["r2"] - r + 1), ("colspan", b["c2"] - c + 1)) if x > 1)
                css = [f"font-size:{px(b['size'])}", f"text-align:{b['h']}", f"vertical-align:{'middle' if b['v'] == 'center' else b['v']}",
                       f"padding:0 {px(b['pad'])}", f"font-family:{CSS_FONTS[b['font']]}"]
                if b["bold"]:
                    css.append("font-weight:700")
                if not b["wrap"]:
                    css.append("white-space:pre")
                css += [f"border-{n}:0.6pt solid #000" for s, n in (("l", "left"), ("r", "right"), ("t", "top"), ("b", "bottom")) if s in b["sides"]]
                text = re.sub(r"\d{7}-\d{3}", r'<span class="cus-nb">\g<0></span>', html.escape(show(b["value"], b["fmt"])))  # 零件号不从中间折行
                tds.append(f"<td{span} style='{';'.join(css)}'>{text}</td>")
            out.append(f'<tr style="height:{px(self.heights.get(r, 15.0))}">{"".join(tds)}</tr>')
        out.append("</table>")
        for p in self.pics:
            out.append(f'<img src="{html.escape(src.get(p["name"], ""))}" alt="{p["name"]}" style="left:{px(p["x"])};top:{px(p["y"])};width:{px(p["w"])};height:{px(p["h"])}">')
        return f'<div class="cus-page"><div class="cus-form" style="width:{px(w)}">{"".join(out)}</div></div>'


def serial(iso: str):
    """2026-12-25 → Excel 的日期序号；没有就空。"""
    return (dt.date.fromisoformat(iso) - dt.date(1899, 12, 30)).days if iso else None


def _places(v, least: int, most: int) -> str:
    s = f"{Decimal(str(v)):f}"
    n = len(s.split(".")[1].rstrip("0")) if "." in s else 0
    return "#,##0" + ("." + "0" * min(most, max(least, n)) if max(least, n) else "")


def show(v, fmt: str | None) -> str:
    """格子在打印页上显示的字：跟 Excel 按 fmt 显示的一样。"""
    if v is None:
        return ""
    if fmt == DATE_FMT:
        d = dt.date(1899, 12, 30) + dt.timedelta(days=v)
        return f"{d.year}/{d.month}/{d.day}"
    if fmt == "00":
        return f"{v:02d}"
    if fmt and fmt.startswith("#,##0") and not isinstance(v, str):
        n = len(fmt.split(".")[1]) if "." in fmt else 0
        return f"{Decimal(str(v)).quantize(Decimal(1).scaleb(-n), ROUND_HALF_UP):,f}"
    return str(v)


def _upper(ref: str) -> str:
    return upper_formula(ref).replace('"人民币"&', "", 1)


# ---------------------------------------------------------------- 四张表

def forms(doc: dict, cfg: dict, images: dict[str, bytes] | None = None) -> list[Form]:
    """images：{"seal": 发货人的公章, "sign": 买方签名}，没有就不放。"""
    images = images or {}
    exp = next(e for e in cfg["exporters"] if e["key"] == doc["exporter"])
    seal = images.get("seal") if doc.get("seal") else None
    sign = images.get("sign") if doc.get("buyer_sign") else None
    n = len(doc["lines"])
    n_inv, n_pack, n_con = max(10, n), max(9, n), max(8, n)
    total_ref = f"发票!H{INV_ROW + n_inv}"
    return [declaration(doc, cfg, exp, seal, total_ref), invoice(doc, cfg, seal, n_inv), packing(doc, cfg, seal, n_pack),
            contract(doc, cfg, exp, seal, sign, n_con, n_inv)]


ITEM_ROW = 13  # 报关单第一项商品在第几行（一项占两行）
INV_ROW = 5
PACK_ROW = 9
CON_ROW = 19


def declaration(doc: dict, cfg: dict, exp: dict, seal: bytes | None, total_ref: str) -> Form:
    f = Form("报关单", [5.0, 10.4, 18.0, 14.0, 9.2, 8.2, 11.6, 11.2, 9.0, 10.4, 8.4, 8.4, 10.9])
    lab = {"font": KAI, "size": 9}
    val = {"font": TNR, "size": 10, "h": "center"}

    def pair(r, c1, c2, label, c3, value, end="r", fmt=None, lab_h="left", **kw):
        """标签 + 内容：两格连成一框（中间不画线）。"""
        f.box(r, c1, r, c2, label, "ltb", h=lab_h, **lab)
        f.box(r, c2 + 1, r, c3, value, "tb" + end, fmt=fmt, **{**val, **kw})

    f.box(1, 0, 1, 12, "中华人民共和国海关出口货物报关单", size=16, bold=True, h="center")
    f.box(2, 1, 2, 5, "海关编号：", **lab)
    f.box(2, 6, 2, 12, "预录入编号：", **lab)
    who = f"{exp['code']}\n{exp['name']}"
    pair(3, 0, 1, "境内发货人", 3, who)
    f.box(3, 4, 3, 5, "出境关别", "ltb", **lab)
    f.box(3, 6, 3, 7, "实际出口口岸", "tbr", **lab)
    pair(3, 8, 8, "出口日期", 9, None)
    pair(3, 10, 10, "申报日期", 12, serial(doc["declare_date"]), fmt=DATE_FMT)
    pair(4, 0, 1, "生产销售单位", 3, who)
    pair(4, 4, 4, "运输方式", 5, cfg["transport"], lab_h="center")
    pair(4, 6, 6, "运输工具名称", 7, None)
    pair(4, 8, 8, "提运单号", 12, doc["awb"])
    pair(5, 0, 1, "境外收货人", 3, "\n".join(x for x in (cfg["buyer"]["name"], cfg["buyer"]["aeo"]) if x))
    pair(5, 4, 4, "监管方式", 6, cfg["supervise"], lab_h="center")
    pair(5, 7, 7, "征免性质", 9, cfg["levy"], lab_h="center")
    pair(5, 10, 10, "原产国", 12, cfg["origin"], lab_h="center")
    pair(6, 0, 1, "贸易国（地区）", 2, doc["trade"])
    pair(6, 3, 3, "运抵国（地区）", 5, doc["dest"], lab_h="center")
    pair(6, 6, 6, "指运港", 8, doc["dest"])
    pair(6, 9, 9, "境内货源地", 12, exp["source"])
    pair(7, 0, 1, "许可证号", 2, None)
    pair(7, 3, 3, "成交方式", 5, cfg["deal"], lab_h="center")
    pair(7, 6, 6, "运费", 7, None)
    pair(7, 8, 8, "保费", 9, None)
    pair(7, 10, 10, "杂费", 12, None)
    pair(8, 0, 1, "合同协议号", 2, doc["contract_no"])
    pair(8, 3, 3, "件数", 4, doc["cartons"], lab_h="center")
    pair(8, 5, 5, "包装类型", 6, doc["pack"])
    pair(8, 7, 7, "毛重（千克）", 9, doc["gross"], fmt=_places(doc["gross"] or 0, 0, 4))
    pair(8, 10, 11, "净重（千克）", 12, doc["net"], fmt=_places(doc["net"] or 0, 0, 4))
    n = len(doc["lines"])
    f.boxes[-1]["formula"] = "+".join(f"E{ITEM_ROW + 2 * i + 1}" for i in range(n))
    pair(9, 0, 1, "集装箱号", 2, None)
    pair(9, 3, 3, "随附单证", 12, None)
    f.box(10, 0, 10, 12, "标记唛码及备注", "lrt", **lab)
    f.box(11, 0, 11, 12, doc["remark"], "lrb", font=KAI, size=12, h="center")
    for c1, c2, t in ((0, 0, "项号"), (1, 1, "商品编号"), (2, 3, "商品名称、规格型号"), (4, 5, "数量及单位"), (6, 7, "最终目的国（地区）单价"),
                      (8, 10, "总 价"), (11, 11, "币制"), (12, 12, "征免")):
        f.box(12, c1, 12, c2, t, "tb" + ("l" if c1 == 0 else "") + ("r" if c2 == 12 else ""), h="center", **lab)
    f.heights.update({1: 31.5, 2: 15, 3: 36, 4: 36, 5: 30, 6: 24, 7: 24, 8: 28, 9: 22, 10: 18.5, 11: 28, 12: 23})
    for i, ln in enumerate(doc["lines"]):
        a, b = ITEM_ROW + 2 * i, ITEM_ROW + 2 * i + 1
        f.box(a, 0, b, 0, i + 1, "ltb", fmt="00", **val)
        f.box(a, 1, a, 1, ln["hs"], "t", **val)
        f.box(a, 2, a, 3, ln["name"], "lrt", size=10, h="center")
        f.box(a, 4, a, 4, ln["qty"], "t", fmt=_places(ln["qty"], 0, 4), **val)
        f.box(a, 5, a, 5, ln["unit"], "t", size=10)
        f.box(a, 6, a, 6, doc["dest"], "t", size=10, h="center")
        f.box(a, 7, a, 7, ln["price"], "t", fmt=_places(ln["price"] or 0, 2, 4), **{**val, "h": "right"})
        exact = ln["price"] is not None and (Decimal(str(ln["qty"])) * Decimal(str(ln["price"]))).quantize(Decimal("0.01"), ROUND_HALF_UP) == Decimal(str(ln["amount"]))
        f.box(a, 8, a, 10, ln["amount"], "t", f"ROUND(H{a}*E{a},2)" if exact else None, fmt="#,##0.00", **val)
        f.box(a, 11, a, 11, "USD", "t", **val)
        f.box(a, 12, a, 12, cfg["exempt"], "tr", size=10, h="center")
        f.box(b, 1, b, 1, None, "b")
        f.box(b, 2, b, 3, ln["elements"], "lrb", font=TNR, size=9, h="center")
        f.box(b, 4, b, 4, ln["net"], "b", fmt=_places(ln["net"] or 0, 0, 4), **val)
        f.box(b, 5, b, 5, "千克", "b", size=10)
        f.box(b, 6, b, 10, None, "b")
        f.box(b, 11, b, 11, "美元", "b", size=10, h="center")
        f.box(b, 12, b, 12, None, "rb")
        f.heights[a] = 17
        f.heights[b] = max(34, _lines(ln["elements"], sum(f.widths[2:4]) - 1.5, 9) * 12 + 6)
    r = ITEM_ROW + 2 * n
    if doc.get("confirm"):
        f.box(r, 0, r, 12, cfg["confirm_line"], "lrt", **{**lab, "size": 10})
        f.heights[r] = 24
        r += 1
    ct = exp["contact"]
    f.box(r, 0, r, 12, f"报关联系人：{ct['name']}  电话：{ct['phone']}      邮箱：{ct['email']}", "lr" + ("" if doc.get("confirm") else "t"), **{**lab, "size": 10})
    f.heights[r] = 23
    r += 1
    f.box(r, 0, r, 5, None, "lb")
    f.box(r, 6, r, 7, "合计总价美元：", "b", h="right", **{**lab, "size": 10})
    f.box(r, 8, r, 12, doc["total_upper"], "rb", _upper(total_ref), size=10)
    f.heights[r] = 19
    r += 1
    b1 = r
    f.box(r, 0, r, 1, "录入员", "lt", **lab)
    f.box(r, 2, r, 2, "录入单位", "t", **lab)
    f.box(r, 3, r, 6, "兹声明以上申报无讹并承担法律责任", "tl", h="center", **lab)
    f.box(r, 7, r, 12, "海关审单批注及放行日期（签章）", "lrt", h="center", **lab)
    r += 1
    f.box(r, 0, r, 2, exp["clerk"], "lb", size=10)
    f.box(r, 3, r, 6, None, "l")
    f.box(r, 7, r, 12, None, "lr")
    r += 1
    f.box(r, 0, r, 2, "报关员", "lt", **lab)
    f.box(r, 3, r, 6, "申报单位（签章）", "", h="center", **lab)
    f.box(r, 7, r, 9, "审单", "lb", **lab)
    f.box(r, 10, r, 12, "审价", "rb", **lab)
    r += 1
    f.box(r, 0, r, 2, "单位地址", "l", **lab)
    f.box(r, 3, r, 6, None)
    f.box(r, 7, r, 9, "征税", "lb", **lab)
    f.box(r, 10, r, 12, "统计", "rb", **lab)
    r += 1
    f.box(r, 0, r, 1, "邮编", "lb", **lab)
    f.box(r, 2, r, 2, "电话", "b", **lab)
    f.box(r, 3, r, 4, "填单日期", "b", h="right", **lab)
    f.box(r, 5, r, 6, serial(doc["declare_date"]), "b", "L3", fmt=DATE_FMT, **val)
    f.box(r, 7, r, 9, "查验", "lb", **lab)
    f.box(r, 10, r, 12, "放行", "rb", **lab)
    f.heights.update({b1: 27, b1 + 1: 27, b1 + 2: 25, b1 + 3: 29, b1 + 4: 27})
    if seal:
        f.pic("seal", seal, f.left(4), f.top(b1) + 9, SEAL_PT, SEAL_PT)
    return f


def invoice(doc: dict, cfg: dict, seal: bytes | None, rows: int) -> Form:
    f = Form("发票", [3.8, 8.2, 26.3, 11.6, 6.2, 11.6, 6.2, 17.8])
    c = {"h": "center"}
    f.box(1, 0, 1, 7, "发     票\nINVOICE", size=24, **c)
    f.box(2, 5, 2, 5, " 编  号:\n    NO：", size=11)
    f.box(2, 6, 2, 7, doc["invoice_no"], "b", size=12, **c)
    f.box(3, 0, 3, 1, "商号\nSold to\nMassers:", size=11, **c)
    f.box(3, 2, 3, 3, cfg["buyer"]["name"], "b", size=12, bold=True, v="bottom")
    f.box(3, 5, 3, 5, " 日  期\n  DATE：", size=11)
    f.box(3, 6, 3, 7, serial(doc["declare_date"]), "b", "报关单!L3", fmt=DATE_FMT, size=12, **c)
    for c1, c2, t in ((0, 1, "标记号码\nMark & No"), (2, 2, "货物名称、型号规格\nDescription"), (3, 3, "数量\nQuantity"), (4, 4, "单位\nUnit"),
                      (5, 5, "单  价\nUnit price"), (6, 7, "总金额\nAmount")):
        f.box(4, c1, 4, c2, t, "lrtb", size=12, pad=0, **c)
    f.heights.update({1: 75, 2: 32, 3: 46.5, 4: 36})
    f.box(INV_ROW, 0, INV_ROW + rows - 1, 1, None, "lrtb")
    for i in range(rows):
        r, a = INV_ROW + i, ITEM_ROW + 2 * i
        ln = doc["lines"][i] if i < len(doc["lines"]) else None
        cells = ((2, ln["name"], f"报关单!C{a}", None), (3, ln["qty"], f"报关单!E{a}", _places(ln["qty"], 0, 4)), (4, ln["unit"], f"报关单!F{a}", None),
                 (5, ln["price"], f"报关单!H{a}", _places(ln["price"] or 0, 2, 4)), (6, "USD", None, None),
                 (7, ln["amount"], f"报关单!I{a}", "#,##0.00")) if ln else tuple((x, None, None, None) for x in range(2, 8))
        for cc, v, fm, fmt in cells:
            f.box(r, cc, r, cc, v, "lrtb", fm, fmt=fmt, size=12, **c)
        f.heights[r] = 21
    r = INV_ROW + rows
    f.box(r, 0, r, 1, "合计美元:", "lrtb", size=12, bold=True, **c)
    f.box(r, 2, r, 4, None, "ltb")
    f.box(r, 5, r, 5, "TOTAL:", "tb", size=12, bold=True, h="right")
    f.box(r, 6, r, 6, "USD", "lrtb", size=12, bold=True, **c)
    f.box(r, 7, r, 7, doc["total"], "lrtb", f"SUM(H{INV_ROW}:H{r - 1})", fmt="#,##0.00", size=12, bold=True, **c)
    f.heights[r] = 25.5
    f.box(r + 2, 0, r + 3, 1, "唛头\nMarks", size=14, bold=True, **c)
    f.heights.update({r + 1: 12, r + 2: 20, r + 3: 20})
    if seal:
        f.pic("seal", seal, f.left(2) + 26, f.top(r) - 78, SEAL_PT, SEAL_PT)
    return f


def packing(doc: dict, cfg: dict, seal: bytes | None, rows: int) -> Form:
    f = Form("装箱单", [10.0, 20.6, 14.6, 8.4, 5.4, 14.6, 14.6])
    c = {"h": "center"}
    f.box(1, 0, 1, 6, "装  箱  单", size=22, **c)
    f.box(2, 0, 2, 6, "PACKING LIST", font=TNR, size=20, v="top", **c)
    right = {"font": TNR, "size": 11}
    for r, t, v, fm, fmt in ((3, "日期\nDate:", serial(doc["declare_date"]), "报关单!L3", DATE_FMT),
                             (4, "发票编号\nInvoice No:", doc["invoice_no"], "发票!G2", None), (5, "合约号\nContract No:", doc["contract_no"], "报关单!C8", None)):
        f.box(r, 5, r, 5, t, "" if r == 5 else "b", font=TNR, size=10, h="center")
        f.box(r, 6, r, 6, v, "b", fm, fmt=fmt, **right)
    f.box(4, 0, 4, 0, "客  户\nTo Messrs:", "b", size=9)
    f.box(4, 1, 4, 2, cfg["buyer"]["name"], "b", font=TNR, size=11, v="bottom")
    small = {"font": TNR, "size": 11}
    f.box(6, 0, 7, 0, "船名\nShipped by", "lrtb", **{**small, "size": 10})
    f.box(6, 1, 7, 1, f"由                至\nFrom   {cfg['port_from']}   TO", "lrtb", **small)
    f.box(6, 2, 7, 2, doc["dest"], "lrtb", "报关单!E6", v="bottom", **small)
    f.box(6, 3, 7, 4, "付款条件\nTerms of Payment:", "lrtb", **{**small, "size": 9}, h="center", pad=0)
    f.box(6, 5, 7, 6, None, "lrtb")
    for c1, c2, t in ((0, 0, "箱号\nCtn.No."), (1, 1, "货物名称及规格\nDescription"), (2, 2, "总箱数\nGe.Crate(CTNS)"), (3, 4, "总数量\nGe.Quantity"),
                      (5, 5, "总毛重(千克)\nG.W.: (KG)"), (6, 6, "总净重(千克)\nN.W.: (KG)")):
        f.box(8, c1, 8, c2, t, "lrtb", size=11, pad=0, **c)
    f.heights.update({1: 40, 2: 36, 3: 28, 4: 28, 5: 28, 6: 16, 7: 18, 8: 38})
    last = PACK_ROW + rows - 1
    f.box(PACK_ROW, 0, last, 0, None, "lrtb")
    f.box(PACK_ROW, 2, last, 2, doc["cartons"], "lrtb", "报关单!E8", font=TNR, size=12, **c)
    for i in range(rows):
        r, a = PACK_ROW + i, ITEM_ROW + 2 * i
        ln = doc["lines"][i] if i < len(doc["lines"]) else None
        f.box(r, 1, r, 1, ln and ln["name"], "lrtb", ln and f"报关单!C{a}", size=12, **c)
        f.box(r, 3, r, 3, ln and ln["qty"], "ltb", ln and f"报关单!E{a}", fmt=_places(ln["qty"], 0, 4) if ln else None, font=TNR, size=12, **c)
        f.box(r, 4, r, 4, ln and ln["unit"], "rtb", ln and f"报关单!F{a}", size=10, **c)
        f.box(r, 5, r, 5, ln and ln["gross"], "lrtb", fmt=_places(ln["gross"] or 0, 0, 4) if ln else None, font=TNR, size=12, **c)
        f.box(r, 6, r, 6, ln and ln["net"], "lrtb", ln and f"报关单!E{a + 1}", fmt=_places(ln["net"] or 0, 0, 4) if ln else None, font=TNR, size=12, **c)
        f.heights[r] = 22
    r = last + 1
    tot = {"font": TNR, "size": 12, "bold": True, "h": "center"}
    f.box(r, 0, r, 1, "合计 TOTAL", "lrtb", size=12, bold=True, h="right")
    f.box(r, 2, r, 2, doc["cartons"], "lrtb", f"C{PACK_ROW}", **tot)
    f.box(r, 3, r, 4, None, "lrtb")
    f.box(r, 5, r, 5, doc["gross"], "lrtb", f"SUM(F{PACK_ROW}:F{last})", fmt=_places(doc["gross"] or 0, 0, 4), **tot)
    f.box(r, 6, r, 6, doc["net"], "lrtb", f"SUM(G{PACK_ROW}:G{last})", fmt=_places(doc["net"] or 0, 0, 4), **tot)
    f.heights[r] = 20
    f.heights[r + 1] = 60
    if seal:
        f.pic("seal", seal, f.left(3) + 12, f.top(r) - 78, SEAL_PT, SEAL_PT)
    return f


def contract(doc: dict, cfg: dict, exp: dict, seal: bytes | None, sign: bytes | None, rows: int, n_inv: int) -> Form:
    f = Form("合同", [14.2, 16.0, 13.5, 9.8, 13.1, 5.4, 15.0])
    t10, t9 = {"font": TNR, "size": 10}, {"font": TNR, "size": 9}
    c = {"h": "center"}
    f.box(1, 0, 1, 6, "合       同\nCONTRACT", size=20, **c)
    f.box(2, 0, 2, 6)

    def party(r, label, value):
        f.box(r, 0, r + 1, 0, label, font=TNR, size=10, h="center")
        f.box(r, 1, r + 1, 3, value, "b", size=10)

    party(3, "卖    方\nSellers:", exp["name"])
    party(5, "地    址\nAddress:", exp["address"])
    f.box(7, 0, 8, 0, "电    话\nTEL:", **t10, h="center")
    f.box(7, 1, 8, 1, None, "b")
    f.box(7, 2, 8, 2, "传  真\nFAX:", **t10, h="center")
    f.box(7, 3, 8, 3, None, "b")
    party(9, "买    方\nBuyers:", cfg["buyer"]["name"])
    party(11, "地    址\nAddress:", "\n".join(cfg["buyer"]["address"]))
    f.box(13, 0, 14, 0, "电    话\nTEL:", **t10, h="center")
    f.box(13, 1, 14, 1, None, "b")
    f.box(13, 2, 14, 2, "传  真\nFAX:", **t10, h="center")
    f.box(13, 3, 14, 3, None, "b")
    f.box(7, 4, 8, 4, "合同号码\nContract No:", **t10, h="right")
    f.box(7, 5, 8, 6, doc["contract_no"], "b", "报关单!C8", font=TNR, size=11, v="bottom", **c)
    f.box(9, 4, 10, 4, "日     期\nDate:", **t10, h="right")
    f.box(9, 5, 10, 6, serial(doc["contract_date"]), "b", fmt=DATE_FMT, font=TNR, size=11, v="bottom", **c)
    f.box(15, 0, 15, 6, "经买卖双方确认根据下列条款订立本合同", size=9.5)
    f.box(16, 0, 16, 6, "This contract is made out by the Sellers and Buyers as per the following terms and conditions mutually confirmed:", wrap=False, **t9)
    for c1, c2, a, b in ((0, 1, "(1)货物名称及规格", "Name of commodity"), (2, 2, "(2) 数 量", "Quantity"), (3, 3, "(3)单 位", "Unit"), (4, 4, "(4)单价", "Unit Price"),
                         (5, 6, "(5)   金  额", "Amount")):
        f.box(17, c1, 17, c2, a, "lrt", **t10, h="center")
        f.box(18, c1, 18, c2, b, "lrb", **t10, h="center")
    f.heights.update({1: 58, 2: 6, **{r: 14.5 for r in range(3, 15)}, 5: 15, 6: 15, 11: 15, 12: 15, 15: 16, 16: 14, 17: 15, 18: 15})
    for i in range(rows):
        r, a = CON_ROW + i, ITEM_ROW + 2 * i
        ln = doc["lines"][i] if i < len(doc["lines"]) else None
        f.box(r, 0, r, 1, ln and ln["name"], "lrtb", ln and f"报关单!C{a}", size=11, **c)
        f.box(r, 2, r, 2, ln and ln["qty"], "lrtb", ln and f"报关单!E{a}", fmt=_places(ln["qty"], 0, 4) if ln else None, font=TNR, size=11, **c)
        f.box(r, 3, r, 3, ln and ln["unit"], "lrtb", ln and f"报关单!F{a}", size=11, **c)
        f.box(r, 4, r, 4, ln and ln["price"], "lrtb", ln and f"报关单!H{a}", fmt=_places(ln["price"] or 0, 2, 4) if ln else None, font=TNR, size=11, **c)
        f.box(r, 5, r, 5, "USD" if ln else None, "lrtb", font=TNR, size=11, pad=0, **c)
        f.box(r, 6, r, 6, ln and ln["amount"], "lrtb", ln and f"报关单!I{a}", fmt="#,##0.00" if ln else None, font=TNR, size=11, **c)
        f.heights[r] = 21
    r = CON_ROW + rows
    f.box(r, 0, r, 3, "数量及总值允许有  2    %的增减。", size=10)
    f.box(r + 1, 0, r + 1, 3, "        % more or less both in amount and quantity allowed.", **t10)
    f.box(r, 4, r, 4, "总      值", size=10, bold=True, **c)
    f.box(r + 1, 4, r + 1, 4, "Total Amount:", bold=True, **t10, h="center")
    f.box(r, 5, r + 1, 5, "USD", font=TNR, size=11, bold=True, pad=0, wrap=False, **c)
    f.box(r, 6, r + 1, 6, doc["total"], "", f"SUM(G{CON_ROW}:G{r - 1})", fmt="#,##0.00", font=TNR, size=11, bold=True, **c)
    tr = r
    r += 2
    f.box(r, 0, r, 1, "(6)合同总值（大写）", size=10)
    f.box(r + 1, 0, r + 1, 1, "Total Value in Word:", **t10)
    f.box(r, 2, r + 1, 2, "总计美元：", size=11, bold=True, h="right")
    f.box(r, 3, r + 1, 6, usd_upper(doc["total"]) if doc["total"] is not None else "", "", _upper(f"G{tr}"), size=11, bold=True)
    r += 2
    f.box(r, 0, r, 1, "(7)包装及唛头", size=10)
    f.box(r, 2, r, 3, doc["pack"], "", "报关单!G8", size=11)
    f.box(r + 1, 0, r + 1, 2, "Packing and shipping Marks:", **t10)
    r += 2
    f.box(r, 0, r, 1, "(8)装运期", size=10)
    f.box(r + 1, 0, r + 1, 0, "Time of Shipment:", wrap=False, **t10)
    f.box(r + 1, 2, r + 1, 2, serial(doc["ship_by"]), fmt=DATE_FMT, font=TNR, size=11)
    f.box(r + 1, 3, r + 1, 3, "之前", size=10)
    r += 2
    f.box(r, 0, r, 1, f"(9)装运口岸和目的地      {cfg['port_from']}---", size=10, wrap=False)
    f.box(r, 2, r, 2, doc["dest"], "", "报关单!E6", size=11)
    f.box(r, 3, r, 5, "准许分批。", size=10)
    f.box(r + 1, 0, r + 1, 6, "Loading Port & Destination:From      --      with transhipment and partial shipments allowed", wrap=False, **t10)
    r += 2
    f.box(r, 0, r, 6, "(10)保险：由买方按发票全部金额110%投保至   为止的    险。按中国海洋运输保险条款办理。", size=9.5, wrap=False)
    f.box(r + 1, 0, r + 1, 6, "Insurance:To be effected by buyer for 110% of full invoice value covering   up  to only,subject to C.I.C.", wrap=False, **t9)
    r += 2
    f.box(r, 0, r, 0, "(11)付款条件", size=10)
    f.box(r + 1, 0, r + 1, 0, "Terms of Payment", wrap=False, **t10)
    f.box(r, 1, r + 1, 2, cfg["deal"], font=TNR, size=11, **c)
    r += 2
    f.box(r, 0, r, 0, "(12)装运标记", size=10)
    f.box(r + 1, 0, r + 1, 0, "Shipping Marks:", **t10)
    s = r + 2
    f.box(s + 1, 0, s + 1, 1, "买  方", size=11, h="center")
    f.box(s + 1, 3, s + 1, 5, "卖  方", size=11, h="center")
    f.box(s + 2, 0, s + 2, 1, "THE BUYERS", font=TNR, size=11, h="center")
    f.box(s + 2, 3, s + 2, 5, "THE SELLERS", font=TNR, size=11, h="center")
    f.heights.update({x: 15.5 for x in range(tr, s)})
    f.heights.update({s: 50, s + 1: 20, s + 2: 20, s + 3: 24})
    if sign:
        f.pic("sign", sign, f.left(0) + 24, f.top(s) + 3, SIGN_W, SIGN_H)
    if seal:
        f.pic("seal", seal, f.left(3) + 15, f.top(s) - 26, SEAL_PT, SEAL_PT)
    return f


# ---------------------------------------------------------------- 输出

def _one_page(f: Form) -> bool:
    """项数多到缩成一页会看不清（不到六成）时，让它自然分页。"""
    w = sum(f.widths) * PT_PER_UNIT
    k = min(1.0, (PAGE_W - 2 * MARGIN) / w)
    return f.top(f.rows + 1) * k <= (PAGE_H - 2 * MARGIN) / 0.8


def render_xlsx(doc: dict, cfg: dict, images: dict[str, bytes] | None = None) -> bytes:
    st = Styles()
    sheets = [f.sheet(st, _one_page(f)) for f in forms(doc, cfg, images)]
    return workbook(sheets, st.xml())


def render_html(doc: dict, cfg: dict, images: dict[str, bytes] | None = None, src: dict[str, str] | None = None) -> str:
    """打印用：四张表各占一页。src：图片的网址 {"seal": "/assets/…", "sign": …}。"""
    return "".join(f.html(_one_page(f), src or {}) for f in forms(doc, cfg, images))
