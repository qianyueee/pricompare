"""做报关单据（报关单 / 发票 / 装箱单 / 合同，一票四张）。只用标准库。

版式和写法照 Zane 2026-12-10 给的报关单据模版。这是正式申报用的单据，所以规矩是：查得到的才带出来，查不到就留空让人填，不猜：
- 零件、数量：从选的 PO 带出来，几个 PO 可以拼成一票；同一种材质的零件并成一项（跟平时做的一样），可以拆开或挪到别的项；
- 材质：从报价主表（pricompare 的 master.json）按 P/N 查，认得出是铝合金 / 不锈钢 / 塑胶 / 黄铜 / 氧化锆的，带出商品编号和申报要素；
  认不出、或者写了两种材质的，空着；
- 部件名称、申报单价、净重：同一个 P/N 以前申报过的，名称直接带出来，单价和净重只在旁边提示，要人点一下才用。
  PO 上的价不是申报单价，页面上也不拿它当提示；
- 合同协议号：目的国按 contract 选用我们自己的 PO 号（"own"，美国）还是客户的 PO 号（"customer"，新加坡、以色列……），有几个不一样的客户 PO 就空着；
- 金额 = 数量 × 单价，四舍五入到分；单价最多 4 位小数（海关填制规范）。单价除不尽时可以直接填总价，差在四舍五入以内就用填的总价。
抬头、买方、目的国规则、Next Step 对应的目的国、主表位置放 data/customs.json（只在 Mac 上，样子见 deploy/customs.example.json）；
公章、买方签名是 data/assets/ 里的图片。做过的存 data/customs_docs.json；以前申报过的零件（名称、单价、净重）可以放 data/customs_history.json。
"""
from __future__ import annotations

import copy
import datetime as dt
import json
import re
import threading
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

from edits import EditError, _clean, clean_date, order_key, write_atomic
from purchase import CENT, money, rmb_upper

DEFAULT_CONFIG: dict = {
    # 发货人：第一个是默认。seal = data/assets/ 里公章图片的名字，没有这张图就不盖
    "exporters": [{"key": "main", "short": "", "code": "", "name": "", "address": "", "source": "",
                   "clerk": "", "contact": {"name": "", "phone": "", "email": ""}, "seal": "seal"}],
    "buyer": {"name": "", "aeo": "", "address": []},
    "trade_country": "",  # 贸易国（地区）
    # 目的国：pref = 优惠关税那句；contract = 合同协议号用自己的 PO（own）还是客户的 PO（customer）；confirm = 要不要「特殊关系确认」那一行
    "destinations": [
        {"name": "美国", "pref": "不享受", "contract": "own", "confirm": True},
        {"name": "新加坡", "pref": "享受", "contract": "customer"},
        {"name": "以色列", "pref": "不享受", "contract": "customer"},
        {"name": "马来西亚", "pref": "享受", "contract": "customer"},
        {"name": "德国", "pref": "不享受", "contract": "customer"},
        {"name": "日本", "pref": "不确定是否享受", "contract": "customer"},
    ],
    "next_step": {},  # Next Step 写法（小写）→ 目的国
    "remark": "出口货物在最终目的国（地区）{pref}优惠关税/退税",
    "confirm_line": "特殊关系确认：否     价格影响确认：否     支付特许权使用费确认：否",
    "packs": ["纸箱", "木箱", "再生木箱", "卡板", "再生木托"],
    "units": ["件", "套", "个", "支"],
    "pieces": ["支架", "垫片", "底板", "侧板", "外壳", "底座", "密封板", "堵头", "顶针", "水槽", "螺柱", "螺丝", "方管", "盒子", "吸盘"],
    "processes": ["CNC", "钣金"],
    # 材质：商品编号、名称前缀、申报要素里的写法。elements 里 {made} {piece} {process} {pns} 会换掉，规格和抗拉强度填了才加在后面
    "classes": [
        {"key": "al", "word": "铝合金", "hs": "7616999000", "made": "铝合金制", "strength": "302mpa"},
        {"key": "ss", "word": "不锈钢", "hs": "7326909000", "made": "不锈钢制", "strength": "520mpa"},
        {"key": "pl", "word": "塑胶", "hs": "3926901000", "made": "塑胶制", "strength": "30mpa"},
        {"key": "br", "word": "黄铜", "hs": "7419809900", "made": "黄铜制", "strength": ""},
        {"key": "zr", "word": "陶瓷", "hs": "8547100000", "made": "陶瓷制", "strength": "",
         "elements": "0|0|氧化锆100%|200度|{made}|{piece}|加工方式：{process}|零件编号：{pns}"},
    ],
    "elements": "0|0|非工业用，用于半导体设备|{made}|{piece}|加工方式：{process}|型号：{pns}",
    "transport": "航空", "supervise": "一般贸易", "levy": "一般征税", "origin": "中国", "deal": "EXW", "exempt": "照章",
    "port_from": "深圳",
    "ship_months": 1,  # 合同装运期 = 申报日期往后几个月
    "master": "",  # 报价主表 master.json；空 = 和 --password-from 的 config.json 同一个文件夹里的
    "id_prefix": "BG",
}
CONTRACT_MODES = ("own", "customer")
ID_RE = re.compile(r"^[A-Z]{1,6}\d{8}-\d{2,3}$")
MAX_ORDERS = 20
MAX_LINES = 30
MAX_PARTS = 200
MAX_ELEMENTS = 255
MAX_PNS = 6  # 申报要素里最多列几个 P/N，再多写「等 N 款」
PRICE_Q = Decimal("0.0001")
KG_Q = Decimal("0.0001")
SEAL_RE = re.compile(r"^seal(-[a-z0-9]{1,12})?$")


# ---------------------------------------------------------------- 配置

def _pick(d: dict, tpl: dict) -> dict:
    out = copy.deepcopy(tpl)
    for k, v in d.items():
        if k in tpl and isinstance(tpl[k], str):
            out[k] = str(v if v is not None else "")
    return out


def load_config(data: Path) -> dict:
    cfg = copy.deepcopy(DEFAULT_CONFIG)
    try:
        mine = json.loads((data / "customs.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        mine = {}
    if not isinstance(mine, dict):
        return cfg
    tpl = DEFAULT_CONFIG["exporters"][0]
    exps = []
    for e in mine.get("exporters") or []:
        if isinstance(e, dict) and e.get("key") and e.get("name"):
            x = _pick(e, tpl)
            x["contact"] = _pick(e.get("contact") if isinstance(e.get("contact"), dict) else {}, tpl["contact"])
            if not SEAL_RE.match(x["seal"]):
                x["seal"] = ""
            exps.append(x)
    if exps:
        cfg["exporters"] = exps
    b = mine.get("buyer")
    if isinstance(b, dict):
        cfg["buyer"] = {"name": str(b.get("name") or ""), "aeo": str(b.get("aeo") or ""), "address": [str(x) for x in b.get("address") or []]}
    if isinstance(mine.get("next_step"), dict):
        cfg["next_step"] = {str(k).strip().lower(): str(v) for k, v in mine["next_step"].items()}
    for k in ("destinations", "classes"):  # 按 name / key 覆盖或加
        idk = "name" if k == "destinations" else "key"
        for d in mine.get(k) or []:
            if isinstance(d, dict) and d.get(idk):
                cur = next((x for x in cfg[k] if x[idk] == d[idk]), None)
                if cur is None:
                    cfg[k].append(cur := {})
                cur.update(d)
    for k, v in DEFAULT_CONFIG.items():
        if k in mine and k not in ("exporters", "buyer", "next_step", "destinations", "classes"):
            if isinstance(v, str) and isinstance(mine[k], str):
                cfg[k] = mine[k]
            elif isinstance(v, int) and isinstance(mine[k], int):
                cfg[k] = mine[k]
            elif isinstance(v, list) and isinstance(mine[k], list):
                cfg[k] = [str(x) for x in mine[k] if str(x).strip()]
    for c in cfg["classes"]:
        for k in ("word", "hs", "made", "strength"):
            c.setdefault(k, "")
        c["elements"] = c.get("elements") or cfg["elements"]
    for d in cfg["destinations"]:
        d["contract"] = d.get("contract") if d.get("contract") in CONTRACT_MODES else "customer"
        d["confirm"] = bool(d.get("confirm"))
        d["pref"] = str(d.get("pref") or "")
    return cfg


# ---------------------------------------------------------------- 报价主表：P/N → 材质、规格、工艺

# 先认氧化锆（ZIRCONIA），再认别的；氧化铝陶瓷、橡胶、碳钢、环氧板这些没有现成写法的一律不认，留空让人填
_CLASS_RE = [
    ("zr", re.compile(r"氧化锆|ZIRCONIA|ZRO2", re.I)),
    ("ss", re.compile(r"不锈钢|(?<![A-Z])SUS|STAINLESS|(?<![A-Z])SST(?![A-Z])|(?<![\d.])(?:30[1-4]L?|316L?|321|41[06]|420|430|440C?|17-[47]\s*PH|15-5\s*PH)(?![\d.])|NITRONIC", re.I)),
    ("al", re.compile(r"铝合金|铝(?!陶瓷|瓷)|ALUMINUM|ALUMINIUM|(?<![A-Z])AL(?![A-Z0-9])|(?<!\d)(?:2024|3003|5052|5083|6061|6063|6082|7050|7075)(?!\d)|(?<![A-Z])MIC-?6(?!\d)", re.I)),
    ("br", re.compile(r"黄铜|BRASS|(?<![A-Z\d])C?360(?!\d)", re.I)),
    ("pl", re.compile(r"塑胶|塑料|尼龙|亚克力|赛钢|铁氟龙|聚碳酸酯|ACRYLIC|PLEXIGLAS|LEXAN|POLYCARBONATE|NYLON|DELRIN|ACETAL|TEFLON|ULTEM|VESPEL|TORLON|KAPTON|"
                      r"(?<![A-Z])(?:PEEK|POM(?:-C|-H)?|PTFE|UHMW(?:-?PE)?|HDPE|PVC|CPVC|PVDF|PMMA|ABS|PEI|PPS|PET(?:-?[PG])?|PP|PC|U?PE|PA6(?:6)?)(?![A-Z\d])", re.I)),
]
_OTHER_RE = re.compile(r"氧化铝|ALUMINA|AL2O3|MACOR|陶瓷|CERAMIC|橡胶|硅胶|RUBBER|SILICONE|VITON|(?<![A-Z])(?:FKM|EPDM|NBR)(?![A-Z])|FR-?4|(?<![A-Z\d])G-?1[01](?!\d)|环氧|GAROLITE|"
                       r"紫铜|铍铜|COPPER|BRONZE|青铜|钛|TITANIUM|(?<!不锈)(?<!不銹)钢(?!板?不锈)|SPCC|SECC|SGCC|CARBON STEEL|MILD STEEL|A36|泡棉|FOAM", re.I)


def classify(material: str) -> str:
    """材质文字 → 类别（al / ss / pl / br / zr）；认不出、或者认出两种以上，返回空。"""
    s = str(material or "").strip()
    if not s:
        return ""
    if _OTHER_RE.search(re.sub(r"氧化锆陶瓷", "氧化锆", re.sub(r"ZIRCONIA\s*CERAMIC", "ZIRCONIA", s, flags=re.I))):
        return ""
    hits = {k for k, rx in _CLASS_RE if rx.search(s)}
    return hits.pop() if len(hits) == 1 else ""


_SHEET_RE = re.compile(r"钣金|SHH?E*T?\s*-?\s*METAL|激光切割|折弯", re.I)
_MACHINE_RE = re.compile(r"CNC|车床|磨床|铣|线割|LATHE", re.I)


def process_of(text: str) -> str:
    """主表里的工艺 → 申报要素的加工方式：钣金 / CNC（车床、磨床、线割也按模版写 CNC）；两种都写了、或者没写的，空着。"""
    sheet, machine = bool(_SHEET_RE.search(str(text or ""))), bool(_MACHINE_RE.search(str(text or "")))
    return "" if sheet == machine else "钣金" if sheet else "CNC"


class Master:
    """报价主表 master.json（只读）：P/N → {material, size, process}。文件没变就用上次读的。"""

    COLS = {"pn": 3, "material": 23, "process": 26, "size": 27}

    def __init__(self):
        self.lock = threading.Lock()
        self.stamp = None
        self.parts: dict[str, dict] = {}

    def lookup(self, path: Path) -> dict[str, dict]:
        try:
            st = path.stat()
        except OSError:
            return {}
        stamp = (str(path), st.st_mtime_ns, st.st_size)
        with self.lock:
            if stamp != self.stamp:
                try:
                    self.parts = self._read(path)
                    self.stamp = stamp
                except (OSError, ValueError):
                    return self.parts
            return self.parts

    def _read(self, path: Path) -> dict[str, dict]:
        doc = json.loads(path.read_text(encoding="utf-8"))
        rows = (doc.get("master") or {}).get("rows") if isinstance(doc, dict) else None
        out: dict[str, dict] = {}
        for r in rows if isinstance(rows, list) else []:
            cells = r.get("cells") if isinstance(r, dict) else None
            if not isinstance(cells, list) or len(cells) <= max(self.COLS.values()):
                continue
            v = {k: str(cells[i] if cells[i] is not None else "").strip() for k, i in self.COLS.items()}
            pn = v.pop("pn").upper()
            if not pn:
                continue
            cur = out.setdefault(pn, {"material": "", "size": "", "process": "", "all": []})
            for k, x in v.items():
                if x:
                    cur[k] = x  # 同一个 P/N 有几行：以后面（新）的为准
            if v["material"] and v["material"] not in cur["all"]:
                cur["all"].append(v["material"])
        for cur in out.values():  # 几行写的材质互相矛盾的，不带
            kinds = {classify(m) for m in cur.pop("all")} - {""}
            cur["cls"] = classify(cur["material"]) if len(kinds) == 1 else ""
            cur["mixed"] = len(kinds) > 1
        return out


# ---------------------------------------------------------------- 小工具

def add_months(iso: str, n: int) -> str:
    """2026-12-25 加 1 个月 → 2027-01-25；月底没有那一天就用那个月最后一天。"""
    d = dt.date.fromisoformat(iso)
    m = d.month - 1 + n
    y, m = d.year + m // 12, m % 12 + 1
    last = (dt.date(y + m // 12, m % 12 + 1, 1) - dt.timedelta(days=1)).day
    return dt.date(y, m, min(d.day, last)).isoformat()


def usd_upper(amount) -> str:
    """2730.01 → 贰仟柒佰叁拾元零壹分。"""
    return rmb_upper(amount)[len("人民币"):]


def _num(v):
    """整数写成 int，小数去掉尾 0。"""
    d = Decimal(str(v))
    return int(d) if d == d.to_integral_value() else float(d)


def pns_text(parts: list[dict]) -> str:
    seen = list(dict.fromkeys(str(p.get("pn") or "").strip() for p in parts))
    seen = [x for x in seen if x]
    return "、".join(seen) if len(seen) <= MAX_PNS else f"{'、'.join(seen[:MAX_PNS])} 等{len(seen)}款"


def piece_of(name: str, cls: dict | None) -> str:
    """铝合金支架 → 支架（申报要素里只写部件名）。"""
    word = (cls or {}).get("word") or ""
    return name[len(word):] if word and name.startswith(word) else name


def compose_elements(line: dict, cfg: dict) -> str:
    """按材质的写法拼申报要素；没选材质就是空。网页上 customs.js 的 cusElements 是同一套。"""
    cls = next((c for c in cfg["classes"] if c["key"] == line.get("cls")), None)
    if not cls:
        return ""
    vals = {"made": cls["made"], "piece": piece_of(str(line.get("name") or ""), cls), "process": line.get("process") or "", "pns": pns_text(line.get("parts") or [])}
    segs = []
    for seg in cls["elements"].split("|"):
        out = seg
        for k, v in vals.items():
            out = out.replace("{%s}" % k, v)
        if "{pns}" in seg and not vals["pns"]:
            continue
        segs.append(out)
    if line.get("size"):
        segs.append(f"规格：{line['size']}")
    if line.get("strength"):
        segs.append(f"抗拉强度：{line['strength']}")
    return "|".join(segs)


def split_gross(gross, nets: list) -> list:
    """总毛重按净重分到每一项（装箱单用），分到 2 位小数，零头放最重的那项，保证加起来等于总毛重。"""
    g, ns = Decimal(str(gross)), [Decimal(str(n)) for n in nets]
    total = sum(ns)
    if total <= 0:
        return [None] * len(ns)
    q = CENT if g >= 1 and all(n * g / total >= Decimal("0.1") for n in ns) else KG_Q
    out = [(g * n / total).quantize(q, ROUND_HALF_UP) for n in ns]
    k = max(range(len(ns)), key=lambda i: ns[i])
    out[k] += g - sum(out)
    return [_num(x) for x in out]


# ---------------------------------------------------------------- 带出默认内容

def _toks(text) -> list[str]:
    return [t for t in re.split(r"[\s/,，、;；]+", str(text or "").strip()) if t]


def customer_pos(o: dict) -> list[str]:
    """这个 PO 的客户 PO 号（表头和每行上的，去重）；TBD 之类不算。"""
    out = []
    for raw in [o.get("customer_po"), *[ln.get("customer_po") for ln in o.get("lines") or [] if isinstance(ln, dict)]]:
        for t in _toks(raw):
            if len(t) >= 5 and any(ch.isdigit() for ch in t) and "TBD" not in t.upper() and t not in out:
                out.append(t)
    return out


def us_invoices(o: dict) -> list[str]:
    """跟单总表里记的美方发票号。"""
    out = []
    for ln in o.get("lines") or []:
        for t in _toks(ln.get("invoice")) if isinstance(ln, dict) else []:
            if re.fullmatch(r"\d{5,7}", t) and t not in out:
                out.append(t)
    return out


def destination(orders: list[dict], cfg: dict) -> str:
    """按 Next Step 认目的国；一票里认出两个以上、或者有认不出的，空着。"""
    seen = set()
    for o in orders:
        for ln in o.get("lines") or []:
            step = str((ln.get("next_step") if isinstance(ln, dict) else "") or o.get("next_step") or "").strip().lower()
            if step:
                seen.add(cfg["next_step"].get(step, ""))
    return seen.pop() if len(seen) == 1 else ""


def header_choices(orders: list[dict]) -> dict:
    """合同协议号、合同日期、发票编号的两种默认写法，网页按目的国的 contract 选。"""
    pos = [str(o.get("po") or "") for o in orders]
    cust, invs = [], []
    for o in orders:
        cust += [x for x in customer_pos(o) if x not in cust]
        invs += [x for x in us_invoices(o) if x not in invs]
    dates = {str(o.get("order_date") or "")[:10] for o in orders}
    own = "+".join(dict.fromkeys(x for x in pos if x))
    inv = invs[0] if len(invs) == 1 else ""
    return {
        "own": {"contract_no": own, "contract_date": dates.pop() if len(dates) == 1 else "", "invoice_no": inv or own},
        "customer": {"contract_no": cust[0] if len(cust) == 1 else "", "contract_date": "", "invoice_no": inv},
        "contracts": [own, *cust] if own else cust, "invoices": invs,
        "dates": [{"po": str(o.get("po") or ""), "date": str(o.get("order_date") or "")[:10]} for o in orders if o.get("order_date")],
    }


def _hist_for(pn: str, history: dict) -> dict | None:
    h = history.get(pn.upper())
    return dict(h) if h else None


def draft_lines(orders: list[dict], cfg: dict, master: dict, history: dict) -> list[dict]:
    """PO 的零件 → 申报的项：认得出材质的，同材质、同加工方式并一项（工艺没写的跟着同材质的走）；认不出材质的各自一项。"""
    out = []
    for o in orders:
        for ln in o.get("lines") or []:
            if not isinstance(ln, dict) or not (ln.get("pn") or ln.get("desc")):
                continue
            pn = str(ln.get("pn") or "").strip()
            m = master.get(pn.upper()) or {}
            part = {"key": order_key(o), "po": str(o.get("po") or ""), "pn": pn, "rev": str(ln.get("rev") or ""), "desc": str(ln.get("desc") or ""),
                    "qty": ln.get("qty") if isinstance(ln.get("qty"), (int, float)) else "", "material": m.get("material", ""), "size": m.get("size", ""), "process": m.get("process", ""),
                    "mixed": bool(m.get("mixed")), "hist": _hist_for(pn, history)}
            cls = m.get("cls") or ""
            if not cls and not m.get("material") and part["hist"]:  # 主表里没写材质，但以前申报过：按申报过的名称认
                cls = next((c["key"] for c in cfg["classes"] if c["word"] and str(part["hist"].get("name") or "").startswith(c["word"])), "")
            how = process_of(m.get("process", ""))
            same = next((r for r in out if cls and r["cls"] == cls and (r["process"] == how or not how or not r["process"])), None)
            if same:
                same["parts"].append(part)
                same["process"] = same["process"] or how
                continue
            c = next((x for x in cfg["classes"] if x["key"] == cls), None)
            row = {"cls": cls if c else "", "hs": c["hs"] if c else "", "name": "", "unit": "件", "price": "", "amount": "", "net": "", "process": how,
                   "size": "", "strength": "", "elements": "", "elements_auto": True, "parts": [part]}
            out.append(row)
    for row in out:
        fill_from_history(row, cfg)
        row["qty"] = sum((Decimal(str(p["qty"])) for p in row["parts"] if p["qty"] != ""), Decimal(0))
        row["qty"] = _num(row["qty"]) if row["qty"] else ""
        row["elements"] = compose_elements(row, cfg)
    return out


def fill_from_history(row: dict, cfg: dict) -> None:
    """这一项里的 P/N 以前全都申报过、而且叫法一样，才把名称带出来。"""
    word = next((c["word"] for c in cfg["classes"] if c["key"] == row["cls"]), "")
    names = {str((p.get("hist") or {}).get("name") or "") for p in row["parts"]}
    if word and len(names) == 1 and (name := names.pop()).startswith(word):
        row["name"] = name


def draft(orders: list[dict], cfg: dict, master: dict, history: dict, today: str) -> dict:
    """新做一票时编辑页里的默认内容。"""
    exp = cfg["exporters"][0]
    dest = destination(orders, cfg)
    rule = next((d for d in cfg["destinations"] if d["name"] == dest), None)
    ch = header_choices(orders)
    head = ch[rule["contract"]] if rule else {"contract_no": "", "contract_date": "", "invoice_no": ""}
    awbs = {str(o.get("tracking") or "").strip() for o in orders}
    awb = awbs.pop() if len(awbs) == 1 else ""
    return {
        "id": "", "exporter": exp["key"], "orders": [{"key": order_key(o), "po": str(o.get("po") or ""), "supplier": o.get("supplier") or ""} for o in orders],
        "declare_date": today, "awb": awb if re.fullmatch(r"[\d ]{8,20}", awb) else "", **head,
        "ship_by": add_months(today, cfg["ship_months"]), "dest": dest, "trade": cfg["trade_country"],
        "remark": cfg["remark"].replace("{pref}", rule["pref"]) if rule and rule["pref"] else "", "confirm": bool(rule and rule["confirm"]),
        "pack": "", "cartons": "", "gross": "", "seal": True, "buyer_sign": True, "lines": draft_lines(orders, cfg, master, history), "choices": ch,
    }


# ---------------------------------------------------------------- 检查和计算

def _dec(v, what: str, limit: float, places: Decimal | None) -> Decimal | None:
    s = str(v if v is not None else "").replace(",", "").replace("$", "").strip()
    if not s:
        return None
    try:
        d = Decimal(s)
    except ArithmeticError:
        raise EditError(f"{what}要是数字") from None
    if not d.is_finite() or d < 0 or d >= Decimal(str(limit)):
        raise EditError(f"{what}不对")
    return d if places is None else d.quantize(places, ROUND_HALF_UP)


def build(payload, orders_by_key: dict[str, dict], cfg: dict) -> dict:
    """检查网页发来的一票，重新算数量、金额、重量。没填完也能存（草稿），缺什么看 problems()。"""
    if not isinstance(payload, dict):
        raise EditError("请求不对")
    did = str(payload.get("id") or "")
    if did and not ID_RE.match(did):
        raise EditError("单据编号不对")
    exp = next((e for e in cfg["exporters"] if e["key"] == payload.get("exporter")), None)
    if exp is None:
        raise EditError("请选境内发货人")
    keys = payload.get("orders")
    if not isinstance(keys, list) or not keys or len(keys) > MAX_ORDERS:
        raise EditError(f"一票要选 1 到 {MAX_ORDERS} 个 PO")
    orders = []
    for k in keys:
        k = str(k.get("key") if isinstance(k, dict) else k)
        o = orders_by_key.get(k)
        if o is None:
            raise EditError(f"找不到 {k.replace('|', ' ')}（可能刚被删了），请刷新", 404)
        if k not in [x["key"] for x in orders]:
            orders.append({"key": k, "po": str(o.get("po") or ""), "supplier": o.get("supplier") or ""})
    text = {k: _clean(payload.get(k), n, what) for k, n, what in (
        ("awb", 40, "提运单号"), ("contract_no", 80, "合同协议号"), ("invoice_no", 40, "发票编号"), ("dest", 20, "目的国"), ("trade", 20, "贸易国"),
        ("remark", 120, "标记唛码及备注"), ("pack", 20, "包装类型"))}
    dates = {k: clean_date(payload.get(k), what) for k, what in (("declare_date", "申报日期"), ("contract_date", "合同日期"), ("ship_by", "装运期"))}
    cartons = _dec(payload.get("cartons"), "件数", 1e5, None)
    if cartons is not None and cartons != cartons.to_integral_value():
        raise EditError("件数要是整数")
    gross = _dec(payload.get("gross"), "毛重", 1e6, KG_Q)
    rows = payload.get("lines")
    if not isinstance(rows, list) or not rows:
        raise EditError("至少要有一项商品")
    if len(rows) > MAX_LINES:
        raise EditError(f"一票最多 {MAX_LINES} 项")
    lines, nparts = [], 0
    for i, r in enumerate(rows, 1):
        if not isinstance(r, dict):
            raise EditError("请求不对")
        lines.append(_build_line(r, f"第 {i} 项", orders, cfg))
        nparts += len(lines[-1]["parts"])
    if nparts > MAX_PARTS:
        raise EditError(f"一票最多 {MAX_PARTS} 行零件")
    amounts = [Decimal(str(x["amount"])) for x in lines if x["amount"] is not None]
    nets = [Decimal(str(x["net"])) for x in lines if x["net"] is not None]
    total = sum(amounts, Decimal(0)) if len(amounts) == len(lines) else None
    net = sum(nets, Decimal(0)) if len(nets) == len(lines) else None
    grosses = split_gross(gross, [x["net"] for x in lines]) if gross is not None and net is not None else [None] * len(lines)
    for x, g in zip(lines, grosses):
        x["gross"] = g
    return {
        "id": did, "exporter": exp["key"], "orders": orders, **text, **dates, "confirm": payload.get("confirm") is True,
        "cartons": int(cartons) if cartons is not None else None, "gross": _num(gross) if gross is not None else None,
        "net": _num(net) if net is not None else None, "lines": lines,
        "total": money(total) if total is not None else None, "total_upper": usd_upper(total) if total is not None else "",
        "seal": payload.get("seal") is not False, "buyer_sign": payload.get("buyer_sign") is not False,
        "note": _clean(payload.get("note"), 200, "备注"),
    }


def _build_line(r: dict, what: str, orders: list[dict], cfg: dict) -> dict:
    cls = str(r.get("cls") or "")
    if cls and cls not in [c["key"] for c in cfg["classes"]]:
        raise EditError(f"{what}的材质不对")
    hs = re.sub(r"[\s.]", "", _clean(r.get("hs"), 20, f"{what}的商品编号"))
    if hs and not re.fullmatch(r"\d{8}|\d{10}|\d{13}", hs):
        raise EditError(f"{what}的商品编号要是 10 位数字")
    keys = {o["key"]: o for o in orders}
    parts, qty = [], Decimal(0)
    for p in r.get("parts") or []:
        if not isinstance(p, dict):
            raise EditError("请求不对")
        o = keys.get(str(p.get("key") or ""))
        if o is None:
            raise EditError(f"{what}里有零件不在选的 PO 里，请去掉或把那个 PO 加回来")
        q = _dec(p.get("qty"), f"{what}零件 {p.get('pn') or ''} 的数量", 1e8, None)
        if q is not None and q != q.quantize(PRICE_Q):
            raise EditError(f"{what}零件 {p.get('pn') or ''} 的数量小数太多")
        qty += q or 0
        parts.append({"key": o["key"], "po": o["po"], "pn": _clean(p.get("pn"), 40, "零件号"), "rev": _clean(p.get("rev"), 12, "版本"),
                      "desc": _clean(p.get("desc"), 200, "描述"), "material": _clean(p.get("material"), 200, "材质"),
                      "size": _clean(p.get("size"), 200, "尺寸"), "process": _clean(p.get("process"), 80, "工艺"), "qty": _num(q) if q is not None else None})
    if not parts:
        raise EditError(f"{what}没有零件，请去掉这一项")
    price = _dec(r.get("price"), f"{what}的单价", 1e8, PRICE_Q)
    typed = _dec(r.get("amount"), f"{what}的总价", 1e10, CENT)
    amount = None
    if qty > 0:
        if price is None and typed is not None:
            price = (typed / qty).quantize(PRICE_Q, ROUND_HALF_UP)
        if price is not None:
            amount = (qty * price).quantize(CENT, ROUND_HALF_UP)
            if typed is not None and abs(typed - qty * price) <= qty * Decimal("0.00005") + Decimal("0.0051"):
                amount = typed
    net = _dec(r.get("net"), f"{what}的净重", 1e6, KG_Q)
    row = {
        "cls": cls, "hs": hs, "name": _clean(r.get("name"), 40, f"{what}的商品名称"), "unit": _clean(r.get("unit"), 6, f"{what}的单位") or "件",
        "qty": _num(qty), "price": _num(price) if price is not None else None, "amount": money(amount) if amount is not None else None,
        "net": _num(net) if net is not None else None, "process": _clean(r.get("process"), 20, f"{what}的加工方式"),
        "size": _clean(r.get("size"), 80, f"{what}的规格"), "strength": _clean(r.get("strength"), 20, f"{what}的抗拉强度"),
        "elements_auto": r.get("elements_auto") is not False, "parts": parts,
    }
    auto = compose_elements(row, cfg)
    row["elements"] = auto if row["elements_auto"] and auto else _clean(r.get("elements"), 400, f"{what}的申报要素")
    return row


def problems(doc: dict, cfg: dict) -> list[str]:
    """还缺什么；都齐了才能导出、打印。"""
    out = []
    for k, what in (("declare_date", "申报日期"), ("contract_no", "合同协议号"), ("contract_date", "合同日期"), ("ship_by", "装运期"), ("invoice_no", "发票编号"),
                    ("dest", "运抵国"), ("trade", "贸易国"), ("remark", "优惠关税那句"), ("pack", "包装类型")):
        if not doc.get(k):
            out.append(f"{what}没填")
    if not doc.get("cartons"):
        out.append("件数没填")
    if not doc.get("gross"):
        out.append("毛重没填")
    for i, ln in enumerate(doc["lines"], 1):
        for k, what in (("hs", "商品编号"), ("name", "商品名称"), ("process", "加工方式"), ("elements", "申报要素"), ("price", "单价"), ("net", "净重")):
            if not ln.get(k):
                out.append(f"第 {i} 项{what}没填")
        bad = [p["pn"] or p["desc"] for p in ln["parts"] if not p.get("qty")]
        if bad:
            out.append(f"第 {i} 项 {bad[0]} 数量没填")
        if ln.get("hs") and len(ln["hs"]) < 10:
            out.append(f"第 {i} 项商品编号要 10 位")
        cls = next((c for c in cfg["classes"] if c["key"] == ln.get("cls")), None)
        if cls and ln.get("name") and not piece_of(ln["name"], cls):
            out.append(f"第 {i} 项名称只有材质，没写是什么部件")
        if len(ln.get("elements") or "") > MAX_ELEMENTS:
            out.append(f"第 {i} 项申报要素超过 {MAX_ELEMENTS} 个字")
    if doc.get("gross") and doc.get("net") and doc["gross"] < doc["net"]:
        out.append(f"毛重 {doc['gross']} 比净重 {doc['net']} 还小")
    exp = next((e for e in cfg["exporters"] if e["key"] == doc["exporter"]), {})
    if not exp.get("name") or not exp.get("code"):
        out.append("发货人抬头还没设（Mac 上 data/customs.json）")
    return out


def file_name(doc: dict) -> str:
    """平时的叫法：<运单号>报关单据；还没有运单号就用 PO 号。"""
    head = re.sub(r"[^\w-]", "", doc.get("awb") or "") or "PO" + "+".join(o["po"] for o in doc["orders"][:4])
    return re.sub(r'[\\/:*?"<>|]', "", f"{head}报关单据")


# ---------------------------------------------------------------- 存取

class CustomsStore:
    """做过的报关单据 data/customs_docs.json（按单据编号）+ 以前申报过的零件 data/customs_history.json。"""

    def __init__(self, data: Path):
        self.path = data / "customs_docs.json"
        self.hist_path = data / "customs_history.json"
        self.lock = threading.Lock()

    def load(self) -> dict[str, dict]:
        try:
            doc = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            raise EditError(f"{self.path.name} 读不了（{e.__class__.__name__}），请 Zane 在 Mac 上看一下", 500) from None
        v = doc.get("docs") if isinstance(doc, dict) else None
        return {str(k): d for k, d in v.items() if isinstance(d, dict)} if isinstance(v, dict) else {}

    def save(self, docs: dict[str, dict]) -> None:
        write_atomic(self.path, json.dumps({"version": 1, "docs": docs}, ensure_ascii=False, indent=1), mode=0o600)

    @staticmethod
    def next_id(docs: dict, day: str, prefix: str) -> str:
        head = f"{prefix}{day.replace('-', '')}-"
        n = max([int(k[len(head):]) for k in docs if k.startswith(head) and k[len(head):].isdigit()] or [0]) + 1
        return f"{head}{n:02d}"

    def history(self) -> dict[str, dict]:
        """P/N → 最近一次申报 {name, price, net_each, date, ref}。存过的单里只有一个 P/N 的项才算数（几种零件并一项的单价不是某一种的）。"""
        out: dict[str, dict] = {}
        try:
            doc = json.loads(self.hist_path.read_text(encoding="utf-8"))
            old = doc.get("parts") if isinstance(doc, dict) else None
        except (OSError, ValueError):
            old = None
        if isinstance(old, dict):
            for pn, h in old.items():
                if isinstance(h, dict):
                    out[str(pn).upper()] = {k: h.get(k) for k in ("name", "price", "net_each", "date", "ref") if h.get(k) not in (None, "")}
        try:
            docs = self.load()
        except EditError:
            return out
        for did, d in sorted(docs.items()):
            if not d.get("complete"):
                continue
            for ln in d.get("lines") or []:
                pns = {str(p.get("pn") or "").upper() for p in ln.get("parts") or []} - {""}
                for pn in pns:
                    h = {"name": ln.get("name"), "date": d.get("declare_date"), "ref": d.get("awb") or did}
                    if len(pns) == 1 and ln.get("qty"):
                        h["price"] = ln.get("price")
                        if ln.get("net"):
                            h["net_each"] = _num((Decimal(str(ln["net"])) / Decimal(str(ln["qty"]))).quantize(Decimal("0.00001"), ROUND_HALF_UP))
                    if str(h["date"] or "") >= str((out.get(pn) or {}).get("date") or ""):  # 只认最近一次，不把更早的单价挂到新日期上
                        out[pn] = {k: v for k, v in h.items() if v}
        return out

    def summary(self) -> tuple[list[dict], dict[str, list[dict]]]:
        """(列表：新的在前, 每个 PO 做过哪几票)。文件坏了就当没有，不影响看页面。"""
        try:
            docs = self.load()
        except EditError:
            return [], {}
        listing, marks = [], {}
        for did, d in docs.items():
            listing.append({"id": did, "awb": d.get("awb"), "dest": d.get("dest"), "date": d.get("declare_date"), "pos": [o.get("po") for o in d.get("orders") or []],
                            "exporter": d.get("exporter"), "total": d.get("total"), "complete": bool(d.get("complete")), "saved_at": d.get("saved_at"), "saved_by": d.get("saved_by")})
            for o in d.get("orders") or []:
                marks.setdefault(str(o.get("key")), []).append({"id": did, "awb": d.get("awb"), "date": d.get("declare_date"), "complete": bool(d.get("complete"))})
        listing.sort(key=lambda x: (str(x.get("saved_at") or ""), x["id"]), reverse=True)
        for v in marks.values():
            v.sort(key=lambda x: (str(x.get("date") or ""), x["id"]), reverse=True)
        return listing, marks
