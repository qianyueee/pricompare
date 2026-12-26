#!/usr/bin/env python3
"""做采购订单的命令行：跟 po.kvstek.com 的「做采购订单」是同一套引擎（同一个服务、同一份条款和版式），给 hermes 用。

Zane 2026-12-23：「以后做采购订单备注五都写13%增值税，xh的是未税价就写未税价，把这个写进网页引擎，然后规则告诉给 hermes，
以后我让他做采购订单的时候让 hermes 用网页引擎用这套规则做」。规则在引擎里，这里只传零件、供方报价和日期：
- 单价按供方记下来的选项（data/purchase_vendors.json）：ZTL = 含税价，兴华 = 未税价；两家都不出「含税总计」那一行；
- 条款 = 标准四条 + 第 5 条价格说明（含税价写含 13% 增值税，兴华写未税价）。别的备注一律不加，Zane 明说要加才用 --extra-term。

  python3 purchase_cli.py show 44640                      # 看这个 PO：零件、Tony 的含税价、供应商交期、做过的采购订单
  python3 purchase_cli.py make 44640 --vendor ZTL --price 1333338-000=3864 --lead 19天 --out ~/out
  python3 purchase_cli.py make 44635A --vendor XH --only 1307904-000,1307905-000 \\
      --price 1307904-000=300 --price 1307905-000=150 --due 2027-01-08 --out ~/out
  python3 purchase_cli.py make 44640 --vendor ZTL --redo --date 2026-12-24 --lead 19天 --out ~/out   # 改已经做过的

做完存进 data/purchases.json（先备份），--out 里出 采购订单-<编号>-<供方>.pdf 和 .xlsx，再拿 PDF 的文字核对一遍。
--trial 试跑：复制一份数据、临时起一个服务来做，正式记录一个字不动。只用标准库；装了 PyMuPDF（fitz）才核对 PDF 文字、出预览图。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote

import purchase
from edits import EditError, clean_date

HERE = Path(__file__).resolve().parent
BASE = "http://127.0.0.1:8792"
CHROMES = ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "google-chrome", "chromium", "chrome")
# 国务院办公厅 2027 年放假安排（2026-11 发布）；调休的周末上班日不算工作日。到 2027 年底要补下一年的。
HOLIDAYS = (("2027-01-01", "2027-01-03"), ("2027-02-05", "2027-02-13"), ("2027-04-03", "2027-04-05"), ("2027-05-01", "2027-05-05"),
            ("2027-06-09", "2027-06-09"), ("2027-09-15", "2027-09-15"), ("2027-10-01", "2027-10-07"))
HOLIDAYS_UNTIL = "2027-12-31"


class CliError(Exception):
    """直接给人看的错误。"""


# ---------------------------------------------------------------- 日期

def is_workday(d: dt.date) -> bool:
    return d.weekday() < 5 and not any(a <= d.isoformat() <= b for a, b in HOLIDAYS)


def add_lead(start: str, lead: str) -> str:
    """订单日期 + 供方报价里写的交期。「19天」按日历天；「15个工作日」从第二天起数，跳过周末和法定假。"""
    m = re.fullmatch(r"\s*(\d{1,3})\s*个?\s*(天|日|日历天|工作日|工作天)\s*", lead)
    if not m:
        raise CliError(f"交期「{lead}」看不懂：写成 19天 或 15工作日（报价只写了数字的，先弄清楚是天还是工作日）")
    n, d = int(m[1]), dt.date.fromisoformat(start)
    if "工作" not in m[2]:
        return (d + dt.timedelta(days=n)).isoformat()
    while n:
        d += dt.timedelta(days=1)
        n -= is_workday(d)
    return d.isoformat()


# ---------------------------------------------------------------- 服务

def call(base: str, path: str, body: dict | None = None, raw: bool = False):
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"} if body is not None else {})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error")
        except ValueError:
            msg = None
        raise CliError(msg or f"{path.split('?')[0]} 返回 HTTP {e.code}") from None
    except OSError as e:
        raise CliError(f"PO 跟单页的服务连不上（{base}，{getattr(e, 'reason', e)}）。先把服务起起来再做，不要绕过它自己拼单") from None
    return data if raw else json.loads(data)


@contextmanager
def trial_server(data: Path):
    """复制一份数据、临时起一个服务，做完就删。"""
    import po_server

    with tempfile.TemporaryDirectory(prefix="po-trial-") as tmp:
        copy = Path(tmp) / "data"
        shutil.copytree(data, copy, ignore=shutil.ignore_patterns("*.bak*", "access", "sheets", "snapshot-*", ".lock"))
        srv = po_server.make_server(po_server.App(copy, Path(tmp) / "none.json", []), 0)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{srv.server_address[1]}", copy
        finally:
            srv.shutdown()
            srv.server_close()


# ---------------------------------------------------------------- 找 PO、供方、零件

def find_orders(orders: list[dict], po: str) -> tuple[list[dict], str]:
    """这个 PO 号的记录；带字母的拆单号（44635A）没有自己的记录时用原号的。返回（记录, 说明）。"""
    hit = [o for o in orders if str(o.get("po") or "").upper() == po]
    base = re.sub(r"[A-Z]+$", "", po)
    if hit or base == po:
        return hit, ""
    return [o for o in orders if str(o.get("po") or "").upper() == base], f"跟单页没有 {po}，挂在 {base} 的记录上"


def pick_vendor(vendors: list[dict], name: str) -> dict:
    v = purchase.find_vendor(vendors, name)
    if not v:
        known = "；".join(f"{'、'.join(x.get('names') or []) or '—'} = {x['name']}" for x in vendors)
        raise CliError(f"没存过供方「{name}」。存过的：{known}。新供方先在网页上做一张，把全称和地址记下来")
    return v


def pick_order(hit: list[dict], vendor: dict, vendors: list[dict], key: str) -> dict:
    if key:
        o = next((o for o in hit if o["key"] == key), None)
        if not o:
            raise CliError(f"没有 {key}；有的是：{'、'.join(o['key'] for o in hit)}")
        return o
    if len(hit) == 1:
        return hit[0]
    same = [o for o in hit if (purchase.find_vendor(vendors, purchase.seller_short(o)) or {}).get("name") == vendor["name"]]
    if len(same) == 1:
        return same[0]
    raise CliError(f"这个 PO 有几条记录：{'、'.join(o['key'] for o in hit)}，用 --key 指明是哪一条")


def split_pns(text: str) -> set[str]:
    return {x.strip().upper() for x in re.split(r"[,，\s]+", text or "") if x.strip()}


def parse_prices(items: list[str]) -> dict[str, str]:
    out = {}
    for it in items:
        pn, eq, price = it.rpartition("=")
        price = price.replace(",", "").replace("¥", "").strip()
        if not eq or not re.fullmatch(r"\d+(\.\d+)?", price):
            raise CliError(f"--price 要写成 P/N=单价，看不懂「{it}」")
        out[pn.strip().upper()] = price
    return out


def build_lines(a: argparse.Namespace, fresh: list[dict], old: dict | None) -> tuple[list[dict], list[str]]:
    """这张单的零件行和单价。单价要么是 --price / --lines 给的供方报价，要么（--redo）沿用上次的，要么明说 --po-price。"""
    notes: list[str] = []
    by_pn = {ln["pn"].upper(): ln for ln in fresh}
    if a.lines:
        rows = json.loads(sys.stdin.read() if a.lines == "-" else Path(a.lines).expanduser().read_text(encoding="utf-8"))
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            raise CliError("--lines 要是 [{line, pn, rev, desc, qty, price}, …]")
        rows = [{**{k: by_pn.get(str(r.get("pn") or "").upper(), {}).get(k, "") for k in ("line", "rev", "desc", "qty")}, "price": "", **r} for r in rows]
    elif old:
        rows = [dict(ln) for ln in old["lines"]]
    else:
        rows = [{**ln, "price": ln["price"] if a.po_price else ""} for ln in fresh]
    only, skip = split_pns(a.only), split_pns(a.skip)
    prices = parse_prices(a.price)
    unknown = (only | skip | set(prices)) - {str(r.get("pn") or "").upper() for r in rows}
    if unknown:
        raise CliError(f"这张单里没有 {'、'.join(sorted(unknown))}（有的是 {'、'.join(dict.fromkeys(str(r.get('pn')) for r in rows))}）")
    rows = [r for r in rows if (not only or str(r.get("pn")).upper() in only) and str(r.get("pn")).upper() not in skip]
    for r in rows:
        r["price"] = prices.get(str(r.get("pn") or "").upper(), r.get("price"))
    missing = [str(r.get("pn")) for r in rows if r["price"] in (None, "")]
    if missing:
        raise CliError(f"没给单价：{'、'.join(dict.fromkeys(missing))}。用 --price P/N=供方自己的报价（ZTL 填含税价，兴华填未税价）；"
                       "供方没报过价、Zane 同意照 Tony 的价做的，加 --po-price")
    if a.po_price and not a.lines and not old:
        used = [str(r["pn"]) for r in rows if str(r["pn"]).upper() not in prices]
        if used:
            notes.append(f"{'、'.join(dict.fromkeys(used))} 用的是 Tony PO 上的价换算的，不是供方报价")
    if a.merge:
        rows = merge_lines(rows)
    left = [ln["pn"] for ln in fresh if ln["pn"] and ln["pn"].upper() not in {str(r.get("pn") or "").upper() for r in rows}]
    if left:
        notes.append(f"PO 上的 {'、'.join(dict.fromkeys(left))} 不在这张单里")
    return [{k: str(r.get(k) if r.get(k) is not None else "") for k in ("line", "pn", "rev", "desc", "qty", "price")} for r in rows], notes


def merge_lines(rows: list[dict]) -> list[dict]:
    """同 P/N、同版本、同单价的几行合成一行，数量相加；行号写成 10/20，太长就空着。"""
    out: dict[tuple, dict] = {}
    for r in rows:
        k = (str(r.get("pn")).upper(), str(r.get("rev")), Decimal(str(r["price"])))
        if k not in out:
            out[k] = {**r, "_lines": [str(r.get("line") or "")], "qty": Decimal(str(r.get("qty") or 0))}
        else:
            out[k]["qty"] += Decimal(str(r.get("qty") or 0))
            out[k]["_lines"].append(str(r.get("line") or ""))
    for r in out.values():
        r["line"] = "/".join(dict.fromkeys(x for x in r.pop("_lines") if x))
        if len(r["line"]) > 12:
            r["line"] = ""
        r["qty"] = f"{r['qty'].normalize():f}"
    return list(out.values())


# ---------------------------------------------------------------- 出文件

def chrome_path() -> str:
    for c in (os.environ.get("PO_CHROME"), *CHROMES):
        p = c and (c if Path(c).is_file() else shutil.which(c))
        if p:
            return p
    raise CliError("没找到 Google Chrome，PDF 出不来（可以用环境变量 PO_CHROME 指定）")


def print_pdf(base: str, no: str, out: Path) -> None:
    """用无界面 Chrome 打开 /?print=<编号> 存成 PDF，跟网页上点「打印 / 存 PDF」一样。"""
    with tempfile.TemporaryDirectory(prefix="po-chrome-") as prof:
        tmp = Path(prof) / "out.pdf"
        cmd = [chrome_path(), "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", f"--user-data-dir={prof}/p",
               "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-pdf-header-footer", "--virtual-time-budget=30000", *os.environ.get("PO_CHROME_ARGS", "").split(),
               f"--print-to-pdf={tmp}", f"{base}/?print={quote(no)}"]
        try:
            r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
        except subprocess.TimeoutExpired:
            raise CliError("Chrome 存 PDF 超过 2 分钟没出来") from None
        if not tmp.is_file() or tmp.stat().st_size < 5000:
            raise CliError(f"Chrome 没存出 PDF（退出码 {r.returncode}）：{r.stderr.decode(errors='replace')[-300:]}")
        shutil.move(tmp, out)


def check_pdf(pdf: Path, doc: dict, cfg: dict, work: Path) -> tuple[int, list[str]]:
    """PDF 的文字跟存的单对一遍，顺便出预览图。返回（页数, 问题）。"""
    try:
        import pymupdf as fitz
    except ImportError:
        try:
            import fitz
        except ImportError:
            return 0, ["没装 PyMuPDF，PDF 的文字没核对"]
    squash = lambda s: re.sub(r"\s+", "", str(s))  # noqa: E731
    with fitz.open(pdf) as d:
        text = squash("".join(p.get_text() for p in d))
        fonts = " ".join(f[3] for p in d for f in p.get_fonts())
        pages = d.page_count
        for i, p in enumerate(d, 1):
            p.get_pixmap(dpi=110).save(work / f"{pdf.stem}-p{i}.png")
    want = [doc["no"], purchase.cn_date(doc["date"]), purchase.cn_date(doc["due"]), doc["customer_po"], doc["seller"]["name"],
            doc["total_upper"], f"¥{doc['total']:,.2f}", *doc["terms"]]
    for ln in doc["lines"]:
        want += [ln["pn"], ln["desc"], f"¥{ln['price']:,.2f}", f"¥{ln['amount']:,.2f}"]
    bad = [f"PDF 里找不到「{w}」" for w in dict.fromkeys(want) if squash(w) and squash(w) not in text]
    if ("含税总计(含" in text) != purchase.options(doc, cfg)["show_taxed"]:
        bad.append("「含税总计」那一行该出没出、或者不该出却出了")
    if "DengXian" not in fonts and "Deng" not in fonts:
        bad.append("PDF 没用上等线字体（data/fonts/）")
    return pages, bad


# ---------------------------------------------------------------- 命令

def cmd_show(a: argparse.Namespace) -> None:
    doc = call(a.base, "/api/orders")
    hit, note = find_orders(doc["orders"], a.po)
    if not hit:
        raise CliError(f"跟单页没有 PO {a.po}（po-sync 每小时 :37 从邮箱同步，刚来的单等一下）")
    if note:
        print(note)
    saved = {x["no"]: x for x in doc["meta"]["purchase"]["list"]}
    for o in hit:
        print(f"\n{o['key']}  客户 PO {o.get('customer_po') or '—'}  Tony 要的交期 {o.get('due_date') or '—'}  下级供方 {o.get('sub_vendor') or '—'}")
        for ln in o.get("lines") or []:
            print(f"  行 {ln.get('customer_line') or '—'}  {ln.get('pn')}  {ln.get('rev') or '—'}  ×{ln.get('qty')}  Tony 含税价 {ln.get('unit_price') or '—'}  {ln.get('desc') or ''}")
        for m in o.get("purchased") or []:
            x = saved.get(m["no"], {})
            print(f"  已做过 {m['no']}（{m['date']}，{x.get('seller')}，存于 {x.get('saved_at')}）")


def cmd_make(a: argparse.Namespace) -> None:
    if a.trial:
        with trial_server(a.data) as (base, copy):
            return make(a, base, copy)
    return make(a, a.base, a.data)


def make(a: argparse.Namespace, base: str, data: Path) -> None:
    doc = call(base, "/api/orders")
    vendors = doc["meta"]["purchase"]["vendors"]
    cfg = purchase.load_config(data)
    vendor = pick_vendor(vendors, a.vendor)
    hit, note = find_orders(doc["orders"], a.po)
    if not hit:
        raise CliError(f"跟单页没有 PO {a.po}（po-sync 每小时 :37 从邮箱同步，刚来的单等一下）")
    notes = [note] if note else []
    no = a.no or f"{cfg['number_prefix']}{a.po}"
    old = purchase.PurchaseStore(data).load().get(no)
    if old and not a.redo:
        raise CliError(f"{no} 已经做过（{old['date']}，{old['seller']['name']}，合计 {old['total']:,.2f}）。要改它加 --redo（会先备份）；是另一张单就用 --no 换编号")
    if a.redo and not old:
        raise CliError(f"没有做过 {no}，去掉 --redo")
    order = next((o for o in hit if old and o["key"] == old["key"]), None) if not a.key else None
    order = order or pick_order(hit, vendor, vendors, a.key)
    today = dt.date.today().isoformat()
    fresh = purchase.draft({**order, "sub_vendor": vendor["name"]}, cfg, vendors, today)
    lines, more = build_lines(a, fresh["lines"], old)
    notes += more

    date = a.date or (old["date"] if old else today)
    if a.lead:
        due = add_lead(date, a.lead)
        if due > HOLIDAYS_UNTIL:
            notes.append(f"交付日期过了 {HOLIDAYS_UNTIL}，放假表还没有那一年的，自己核一下")
    else:
        due = a.due or (old or fresh)["due"]
        if not a.due and not old:
            notes.append(f"交付日期没给，用的是 Tony PO 上的 {due or '（空）'}")
        elif not a.due and date != old["date"]:
            notes.append(f"订单日期从 {old['date']} 改成 {date}，交付日期没给，还是上次的 {due}")
    opts = {k: fresh[k] for k in ("price_mode", "show_taxed")}
    terms = old["terms"] if old and a.keep_terms else purchase.standard_terms(no, cfg)
    terms = purchase.with_price_term(terms, opts, fresh["tax_rate"], cfg) + [t.strip() for t in a.extra_term if t.strip()]
    if old and not a.keep_terms:
        lost = [t for t in old["terms"] if t not in terms and not purchase.is_price_term(t, cfg)]
        if lost:
            notes.append(f"上次那张还有 {len(lost)} 条条款没带过来：{' / '.join(lost)}（要保留加 --keep-terms）")

    if old and not a.trial:
        path = data / "purchases.json"
        shutil.copy2(path, path.with_name(f"{path.name}.bak-{dt.datetime.now():%Y%m%d-%H%M%S}-before-{no}"))
    payload = {"key": order["key"], "no": no, "date": date, "due": due, "customer_po": a.customer_po or (old or fresh)["customer_po"],
               "seller": {"name": vendor["name"], "lines": vendor.get("lines") or []}, "ship_to": (old or fresh)["ship_to"],
               "tax_rate": str(fresh["tax_rate"]), **opts, "lines": lines, "terms": terms, "seal": True, "remember": False}
    d = call(base, "/api/purchase/save", {"by": a.by, "purchase": payload})["purchase"]

    out = a.out.expanduser()
    work = out / ".check"  # 预览图和存单内容：给核对和采购表用，不发给供方
    work.mkdir(parents=True, exist_ok=True)
    stem = f"采购订单-{no}-{re.sub(r'[^0-9A-Za-z一-鿿_-]', '', a.vendor)}"
    pdf, xlsx = out / f"{stem}.pdf", out / f"{stem}.xlsx"
    (work / f"{no}.json").write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    xlsx.write_bytes(call(base, f"/api/purchase/xlsx?no={quote(no)}", raw=True))
    print_pdf(base, no, pdf)
    pages, bad = check_pdf(pdf, d, cfg, work)

    unit = "含税" if d["price_mode"] == "incl" else "未税"
    print(f"{'【试跑，没存进正式记录】' if a.trial else '已改好' if old else '已做好'} {no} → {d['seller']['name']}（单价{unit}）")
    print(f"订单日期 {d['date']}，交付日期 {d['due'] or '（空）'}{f'（{a.lead}）' if a.lead else ''}，客户订单号 {d['customer_po']}")
    tony = {ln["pn"].upper(): ln.get("price_incl") for ln in fresh["lines"]}
    rate = 1 + Decimal(str(fresh["tax_rate"])) / 100
    for i, ln in enumerate(d["lines"], 1):
        t = tony.get(ln["pn"].upper())
        incl = Decimal(str(ln["price"])) * (1 if d["price_mode"] == "incl" else rate)
        cmp = "" if t in (None, "") else "，跟 Tony 的含税价一样" if abs(incl - Decimal(str(t))) < 1 else f"，折含税 {incl:,.2f}，Tony 含税价 {t}"
        print(f"  {i}. 行 {ln['line'] or '—'}  {ln['pn']} {ln['rev']}  {ln['qty']} × {ln['price']:,.2f} = {ln['amount']:,.2f}{cmp}")
    print(f"合计（{unit}）{d['total']:,.2f}，共 {d['qty_total']} 件")
    for i, t in enumerate(d["terms"], 1):
        if purchase.is_price_term(t, cfg) or t in a.extra_term:
            print(f"备注 {i}：{t}")
    print(f"文件：{pdf}（{pages or '?'} 页）\n      {xlsx}\n预览图和存单内容：{work}")
    for n in notes:
        print(f"注意：{n}")
    if bad:
        raise CliError("核对没过：" + "；".join(bad))
    print("核对：PDF 上的编号、日期、供方、零件、单价、合计、条款都跟存的单一致")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="做采购订单（跟 po.kvstek.com 同一套引擎）")
    ap.add_argument("--base", default=BASE, help=argparse.SUPPRESS)
    ap.add_argument("--data", type=Path, default=HERE / "data", help=argparse.SUPPRESS)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("show", help="看一个 PO 的零件、价格、做过的采购订单")
    s.add_argument("po")
    m = sub.add_parser("make", help="做一张采购订单：存单 + PDF + Excel")
    m.add_argument("po", help="PO 号，拆单就写带字母的，如 44635A")
    m.add_argument("--vendor", required=True, help="供方简称，如 ZTL、XH（也用在文件名里）")
    m.add_argument("--price", action="append", default=[], metavar="P/N=单价", help="供方自己的报价，可写多次；ZTL 填含税价，兴华填未税价")
    m.add_argument("--po-price", action="store_true", help="没给报价的零件照 Tony PO 上的价（兴华自动 ÷1.13）")
    m.add_argument("--only", default="", help="只做这几个 P/N，逗号隔开")
    m.add_argument("--skip", default="", help="不做这几个 P/N")
    m.add_argument("--merge", action="store_true", help="同 P/N、同版本、同单价的几行合成一行")
    m.add_argument("--lines", help="整张单的零件行 JSON 文件（套件一行、改数量用），- 表示标准输入")
    m.add_argument("--date", help="订单日期，默认今天（--redo 默认不变）")
    g = m.add_mutually_exclusive_group()
    g.add_argument("--lead", help="供方报价里的交期：19天（日历天）或 15工作日，从订单日期算")
    g.add_argument("--due", help="交付日期 YYYY-MM-DD；都不给就用 Tony PO 上的（--redo 默认不变）")
    m.add_argument("--no", help="订单编号，默认 PO-<PO 号>")
    m.add_argument("--key", default="", help="跟单页里的记录（PO|供应商），同号有几条时才要")
    m.add_argument("--customer-po", default="", help="客户订单号，默认按 PO")
    m.add_argument("--extra-term", action="append", default=[], help="第 5 条后面再加一条备注；只有 Zane 明说要加才用")
    m.add_argument("--redo", action="store_true", help="改已经做过的这张：没给的零件、单价沿用上次的")
    m.add_argument("--keep-terms", action="store_true", help="--redo 时保留上次的条款（价格说明照样换成现在的）")
    m.add_argument("--by", default="hermes", help="谁做的，记在跟进记录里")
    m.add_argument("--out", type=Path, required=True, help="文件放哪个文件夹")
    m.add_argument("--trial", action="store_true", help="试跑：不动正式记录")
    a = ap.parse_args(argv)
    a.po = re.sub(r"^PO[-\s]*", "", a.po.strip().upper())
    try:
        if a.cmd == "make":
            a.date, a.due = clean_date(a.date, "订单日期"), clean_date(a.due, "交付日期")
        (cmd_show if a.cmd == "show" else cmd_make)(a)
    except (CliError, EditError) as e:
        print(f"✗ {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
