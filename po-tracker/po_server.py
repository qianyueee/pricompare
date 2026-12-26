#!/usr/bin/env python3
"""PO 跟单列表页的小服务（po.kvstek.com）。只用 Python 标准库，Python 3.9+ 可跑。

  python3 po_server.py --data ~/apps/po-tracker/data \
      --password-from ~/apps/pricompare-data/config.json --host po.kvstek.com [--port 8792]

- 只监听 127.0.0.1，外面的人只能经 Cloudflare 通道（cloudflared → 127.0.0.1:8792）进来。
- 密码和报价页（quote.kvstek.com）同一个：从 pricompare 的 config.json 读 "password"（scrypt 哈希），
  每次登录都重新读，报价页换了密码这里马上跟着换，已登录的人全部作废。
- 经 Cloudflare 来的请求（带 cf-* 头，或 Host 不是 localhost）一律要密码 cookie；
  Host 必须是 --host 列出的域名，否则拒绝。本机直接访问（Host 是 localhost、没有 cf-* 头）不用密码。
- 数据：data/orders.json（起点：跟单总表导入的）+ data/mail_orders.json（po_sync.py 每小时从 zill@ 抓的原始信息，
  只挂邮件、只加新单，见 mailsync.py）+ data/overrides.json（Zane 手工更正，可选；
  键是 PO 号，同号两家供应商时可写 "44278|兴华"）+ data/edits.json（跟单的人在网页上的改动，见 edits.py）。
- 在网页上改东西要另一个「编辑密码」（查看密码 Tony 也有）：python3 po_server.py set-edit-password --data <数据目录>
  本机直接访问不用。改动记在 data/history.jsonl，页面上显示成「跟进记录」。
- 开 Invoice（要编辑权限）：勾 PO → 预览 → 导出 Excel / 打印，见 invoice.py；开过的存 data/invoices.json，抬头地址在 data/invoice.json。
- 做采购订单（要编辑权限）：展开一个 PO →「做采购订单」→ 预览 → 导出 Excel / 打印，见 purchase.py；做过的存 data/purchases.json，
  抬头、收货信息、条款在 data/purchase.json，供方资料记在 data/purchase_vendors.json。命令行出同样的单（hermes 用）：purchase_cli.py。
- 做报关单据（要编辑权限）：展开一个 PO →「做报关单」→ 补发货数据 → 导出 Excel / 打印（报关单、发票、装箱单、合同四张），见 customs.py、customs_form.py；
  做过的存 data/customs_docs.json，抬头、买方、目的国规则在 data/customs.json，材质从报价主表 master.json 按 P/N 查。
- 自动判断「已发单」「已发货」（autoflags.py）：从 zill@ 发给供应商的信（data/mail_index.json）和 shipping@ 的出货单据
  （data/auto.json 里配的 shippingdocs-mail orders.json）看出来，只作提示（每个 PO 的 "auto"），不改人填的任何字段。
- 访问记录：data/access/YYYY-MM.jsonl（打开页面、登录成功/失败、编辑登录）。
- 邮箱登录（Cloudflare Access，见 cf_access.py）：pricompare 的 config.json 里配了 access 和 usersFile 后，
  经 Cloudflare 来、带有效 Cf-Access-Jwt-Assertion 的人按人员名单的 po 权限：editor 直接能改（不用编辑密码），
  viewer 只看，名单上没开 PO 页的出「还没有开通」。没带凭证的照旧走密码。
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import getpass
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import sys
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

import autoflags
import cf_access
import customs
import customs_form
import edits
import invoice
import invoice_xlsx
import mailsync
import purchase
import purchase_xlsx
from edits import EditError, write_atomic

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"

COOKIE = "po_auth"
EDIT_COOKIE = "po_edit"
MAX_JSON = 64 * 1024
MAX_JSON_CUSTOMS = 256 * 1024  # 报关单据一票可以有几十行零件
SESSION_MAX_AGE = 30 * 24 * 3600
FAIL_LIMIT, FAIL_WINDOW = 10, 600  # 全站 10 分钟内错 10 次就先停 10 分钟
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
LOOPBACK = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
API_POST = {"/api/edit-login", "/api/edit-logout", "/api/order/update", "/api/order/add", "/api/order/delete",
            "/api/invoice/save", "/api/purchase/save", "/api/purchase/asset", "/api/customs/save", "/api/customs/delete"}
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}
FONT_FILES = {"/fonts/Deng.ttf": "Deng.ttf", "/fonts/Dengb.ttf": "Dengb.ttf", "/fonts/NotoSerifSC-Bold.otf": "NotoSerifSC-Bold.otf"}
FONT_TYPES = {".ttf": "font/ttf", ".otf": "font/otf"}
ASSET_KINDS = ("logo", "seal")  # 采购订单的 logo 和公章：只在 Mac 的 data/assets/，网页上传（要编辑权限）
SIGN_ASSET = "buyer-sign"  # 报关单据的合同上买方签名的图片；别家发货人的公章是 seal-xx（customs.json 里 exporters 的 seal）
ASSET_TYPES = {".png": "image/png", ".jpg": "image/jpeg"}
MAX_ASSET = 3 * 1024 * 1024
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")


# ---------------------------------------------------------------- 密码（和 pricompare 的 password.ts 同一格式）

def verify_password(password: str, stored: str) -> bool:
    """stored = scrypt$<盐 base64>$<哈希 base64>，scrypt N=16384 r=8 p=1（Node crypto.scrypt 的默认值）。"""
    parts = (stored or "").split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    try:
        salt, want = base64.b64decode(parts[1]), base64.b64decode(parts[2])
    except ValueError:
        return False
    if len(want) < 16 or not salt:
        return False
    got = hashlib.scrypt(unicodedata.normalize("NFC", password).encode("utf-8"), salt=salt,
                         n=16384, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=len(want))
    return hmac.compare_digest(got, want)


def hash_password(password: str) -> str:
    """测试和本地调试用；正式的哈希由 pricompare 的 cli.mjs hash-password 生成。"""
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(unicodedata.normalize("NFC", password).encode("utf-8"), salt=salt,
                       n=16384, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=32)
    return f"scrypt${base64.b64encode(salt).decode()}${base64.b64encode(h).decode()}"


def _sign(key: bytes, password_hash: str, expires: int) -> str:
    mac = hmac.new(key, f"{expires}|{password_hash}".encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).decode().rstrip("=")


def make_session(key: bytes, password_hash: str, now: float | None = None) -> str:
    expires = int(((now if now is not None else time.time()) + SESSION_MAX_AGE) * 1000)
    return f"{expires}.{_sign(key, password_hash, expires)}"


def check_session(token: str, key: bytes, password_hash: str, now: float | None = None) -> bool:
    if not token or not password_hash or "." not in token:
        return False
    exp, sig = token.split(".", 1)
    if not exp.isdigit() or len(exp) > 16 or len(sig) != 43:
        return False
    if int(exp) <= (now if now is not None else time.time()) * 1000:
        return False
    return hmac.compare_digest(sig, _sign(key, password_hash, int(exp)))


# ---------------------------------------------------------------- 配置和数据

class App:
    def __init__(self, data: Path, password_from: Path, hosts: list[str]):
        self.data = data
        self.password_from = password_from
        self.hosts = {h.lower() for h in hosts}
        self.data.mkdir(parents=True, exist_ok=True)
        self.key = self._session_key()
        self.lock = threading.Lock()
        self.store = edits.Store(data)
        self.invoices = invoice.InvoiceStore(data)
        self.purchases = purchase.PurchaseStore(data)
        self.customs = customs.CustomsStore(data)
        self.master = customs.Master()
        self.auto = autoflags.Source(data)
        self.fails: list[float] = []
        self.verifier = cf_access.AccessVerifier()
        self.roster = cf_access.Roster()

    def _session_key(self) -> bytes:
        p = self.data / "session.key"
        if not p.exists():
            fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(secrets.token_bytes(32))
        key = p.read_bytes()
        if len(key) < 32:
            raise SystemExit(f"{p} 太短，删掉它重启会自动重建（所有人要重新登录）")
        return key

    def _shared_config(self) -> dict:
        try:
            cfg = json.loads(self.password_from.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return cfg if isinstance(cfg, dict) else {}

    def password_hash(self) -> str:
        """每次都重新读：报价页换密码后这里立刻生效。读不到就当没配密码（公网一律进不来）。"""
        pw = self._shared_config().get("password")
        return pw if isinstance(pw, str) else ""

    def access_login(self, token: str) -> dict | None:
        """Cloudflare Access 凭证 → 名单上的人（po 为 None = 没开 PO 页）；没配邮箱登录、凭证无效 → None。"""
        cfg = self._shared_config()
        settings = cf_access.normalize_access(cfg.get("access"))
        if not settings or not token:
            return None
        email = self.verifier.verify(token, settings)
        if not email:
            return None
        users_file = cfg.get("usersFile") if isinstance(cfg.get("usersFile"), str) else ""
        return self.roster.lookup(users_file, email) or {"email": email, "name": "", "po": None}

    # 全站登录失败限速
    def locked_out(self) -> bool:
        now = time.time()
        with self.lock:
            self.fails = [t for t in self.fails if now - t < FAIL_WINDOW]
            return len(self.fails) >= FAIL_LIMIT

    def note_fail(self) -> None:
        with self.lock:
            self.fails.append(time.time())

    def _merged(self) -> tuple[dict, list[dict], dict]:
        """(meta, orders, edits 文档)：起点 + 手动新增 + 邮件新抓的 → overrides → 网页改动。不含跟进记录。"""
        p = self.data / "orders.json"
        meta: dict = {}
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
        except FileNotFoundError:
            doc, meta["missing"] = {}, True
        except (OSError, ValueError) as e:
            doc, meta["error"] = {}, f"orders.json 读不了：{e.__class__.__name__}"
        orders = doc.get("orders") if isinstance(doc, dict) else None
        orders = [o for o in orders if isinstance(o, dict)] if isinstance(orders, list) else []
        meta.update({k: v for k, v in doc.items() if k != "orders"} if isinstance(doc, dict) else {})
        try:
            ed = self.store.load()
        except EditError as e:
            ed, meta["edit_error"] = {"patches": {}, "added": []}, str(e)
        orders = edits.Store.with_added(orders, ed)
        orders = self._with_mail(orders, meta)
        if ed["added"] or meta.get("mail_new_count"):
            meta.pop("missing", None)
        overrides = self._overrides()
        if overrides:
            out = []
            for o in orders:
                po = str(o.get("po", ""))
                ov = overrides.get(f"{po}|{o.get('supplier') or ''}", overrides.get(po))
                if isinstance(ov, dict):
                    if ov.get("hidden"):
                        continue
                    o = {**o, **{k: v for k, v in ov.items() if k != "hidden"}, "overridden": sorted(k for k in ov if k != "hidden")}
                out.append(o)
            orders = out
            meta["overrides"] = len(overrides)
        return meta, edits.Store.apply_patches(orders, ed), ed

    def _with_mail(self, orders: list[dict], meta: dict) -> list[dict]:
        """po_sync.py 每小时写的 data/mail_orders.json：只挂邮件、只加新单（见 mailsync.py）。"""
        try:
            doc = json.loads((self.data / "mail_orders.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return orders
        except (OSError, ValueError) as e:
            meta["mail_error"] = f"mail_orders.json 读不了：{e.__class__.__name__}"
            return orders
        if not isinstance(doc, dict) or not isinstance(doc.get("orders"), list):
            meta["mail_error"] = "mail_orders.json 格式不对"
            return orders
        orders, n = mailsync.merge(orders, doc["orders"])
        meta["mail_synced_at"] = doc.get("generated_at")
        meta["mail_new_count"] = n
        return orders

    def orders(self) -> dict:
        meta, orders, _ = self._merged()
        hist = self.store.history()
        last = None
        for o in orders:
            o["key"] = edits.order_key(o)
            h = hist.get(o["key"], [])
            o["history"] = h
            if h and (last is None or h[0].get("at", "") > last.get("at", "")):
                last = h[0]
        if last:
            meta["last_edit"] = {k: last.get(k) for k in ("at", "by", "key")}
        try:  # 自动判断坏了也不能耽误看列表；mail_index.json、出货单据都没有就不判断（页面上也不显示）
            cfg, auto = self.auto.load()
            if auto:
                meta["auto"] = autoflags.annotate(orders, auto, cfg, autoflags.sheet_day(meta))
        except Exception as e:  # noqa: BLE001
            for o in orders:
                o.pop("auto", None)
            meta["auto"] = {"error": f"自动判断出错：{e.__class__.__name__}", "failed": True}
        return {"meta": meta, "orders": orders}

    # ---- 网页上的改动（edits.py）
    def _find(self, orders: list[dict], key: str) -> dict:
        for o in orders:
            if edits.order_key(o) == key:
                return o
        raise EditError("找不到这个 PO（可能刚被别人删了），请刷新", 404)

    def update_order(self, key: str, by: str, changes: dict, note: str) -> dict:
        by = edits.clean_name(by)
        note = edits._clean(note, edits.NOTE_MAX, "跟进备注")
        with self.store.lock:
            meta, orders, ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            cur = self._find(orders, key)
            diff = edits.diff_update(cur, changes or {})
            if not diff and not note:
                raise EditError("没有改动")
            at = edits.now_iso()
            patch = ed["patches"].setdefault(key, {})
            for k, (_old, new) in diff.items():
                patch[k] = new
            if note:
                patch.update(note=note, note_at=at, note_by=by)
            patch.update(updated_at=at, updated_by=by)
            self.store.save(ed)
            rec = {"at": at, "by": by, "key": key, "action": "update", "changes": diff}
            if note:
                rec["note"] = note
            self.store.append_history(rec)
        return rec

    def add_order(self, by: str, order: dict) -> dict:
        by = edits.clean_name(by)
        with self.store.lock:
            meta, orders, ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            at = edits.now_iso()
            o = edits.build_added(order, by, at)
            key = edits.order_key(o)
            if any(edits.order_key(x) == key for x in orders):
                raise EditError(f"已经有 {o['po']}（{o['supplier']}）了", 409)
            ed["added"].append(o)
            ed["patches"].pop(key, None)
            self.store.save(ed)
            rec = {"at": at, "by": by, "key": key, "action": "add"}
            if o.get("note"):
                rec["note"] = o["note"]
            self.store.append_history(rec)
        return rec

    def delete_order(self, key: str, by: str) -> dict:
        by = edits.clean_name(by)
        with self.store.lock:
            meta, _orders, ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            keep = [o for o in ed["added"] if edits.order_key(o) != key]
            if len(keep) == len(ed["added"]):
                raise EditError("只能删网页上手动加的 PO", 403)
            ed["added"] = keep
            ed["patches"].pop(key, None)
            self.store.save(ed)
            rec = {"at": edits.now_iso(), "by": by, "key": key, "action": "delete"}
            self.store.append_history(rec)
        return rec

    # ---- 开 Invoice（invoice.py）：只给有编辑权限的人
    def invoice_extras(self, doc: dict) -> None:
        """给 /api/orders 补上开 invoice 要的：抬头和费率默认值、开过的 invoice、每个 PO 的默认值和开票记录。"""
        cfg = invoice.load_config(self.data)
        listing, marks = self.invoices.summary()
        doc["meta"]["invoice"] = {**{k: cfg[k] for k in ("company", "phone", "email", "contact", "ship_to", "bill_to",
                                                         "footer", "number_suffix", "tiers")}, "list": listing}
        for o in doc["orders"]:
            o["inv"] = {**invoice.vendor_defaults(cfg, o.get("supplier"), o.get("sub_vendor")), "done": invoice.done_date(o)}
            if marks.get(o["key"]):
                o["invoiced"] = marks[o["key"]]
        pcfg = purchase.load_config(self.data)
        plist, pmarks = self.purchases.summary()
        doc["meta"]["purchase"] = {**{k: pcfg[k] for k in ("buyer", "ship_to", "tax_rate", "tbd", "price_mode", "show_taxed", "price_terms")},
                                   "vendors": self.purchases.vendors(), "list": plist,
                                   "assets": {k: int(p.stat().st_mtime) if (p := self.asset_path(k)) else 0 for k in ASSET_KINDS}}
        for o in doc["orders"]:
            if pmarks.get(o["key"]):
                o["purchased"] = pmarks[o["key"]]
        ccfg = customs.load_config(self.data)
        clist, cmarks = self.customs.summary()
        kinds = list(dict.fromkeys([*[e["seal"] for e in ccfg["exporters"] if e["seal"]], SIGN_ASSET]))
        doc["meta"]["customs"] = {**{k: ccfg[k] for k in ("destinations", "remark", "packs", "units", "pieces", "processes", "classes", "ship_months")},
                                  "exporters": [{k: e[k] for k in ("key", "short", "name", "code", "seal")} for e in ccfg["exporters"]],
                                  "assets": {k: int(p.stat().st_mtime) if (p := self.asset_path(k)) else 0 for k in kinds}, "list": clist}
        for o in doc["orders"]:
            if cmarks.get(o["key"]):
                o["customs"] = cmarks[o["key"]]

    def save_invoice(self, by: str, payload) -> dict:
        by = edits.clean_name(by)
        with self.store.lock, self.invoices.lock:
            meta, orders, _ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            inv = invoice.build(payload, {edits.order_key(o): o for o in orders}, invoice.load_config(self.data))
            saved = self.invoices.load()
            before = {str(r.get("key")) for r in (saved.get(inv["no"]) or {}).get("rows") or [] if isinstance(r, dict)}
            at = edits.now_iso()
            saved[inv["no"]] = {**inv, "saved_at": at, "saved_by": by}
            self.invoices.save(saved)
            for r in inv["rows"]:
                if r["key"] not in before:
                    self.store.append_history({"at": at, "by": by, "key": r["key"], "action": "invoice", "no": inv["no"]})
        return saved[inv["no"]]

    def invoice_file(self, no: str) -> tuple[str, bytes]:
        inv = self.invoices.load().get(no)
        if not inv:
            raise EditError("找不到这张 invoice", 404)
        cfg = invoice.load_config(self.data)
        return f"Invoice_{no}.xlsx", invoice_xlsx.render(invoice.fill_tiers(inv, cfg), cfg)

    # ---- 做采购订单（purchase.py）：只给有编辑权限的人
    def purchase_draft(self, key: str) -> dict:
        """预览要的内容：这个 PO 做过采购订单就拿最近存的那张，没做过就按 PO 带出默认值。"""
        _meta, orders, _ed = self._merged()
        o = self._find(orders, key)
        cfg = purchase.load_config(self.data)
        fresh = purchase.draft(o, cfg, self.purchases.vendors(), dt.date.today().isoformat())
        saved = [d for d in self.purchases.load().values() if d.get("key") == key]
        if not saved:
            return {"doc": fresh, "saved": False}
        doc = max(saved, key=lambda d: (str(d.get("date") or ""), str(d.get("saved_at") or "")))
        incl = {str(ln.get("pn") or "").upper(): ln.get("price_incl") for ln in fresh["lines"] if ln.get("pn")}
        lines = [{**ln, "price_incl": incl.get(str(ln.get("pn") or "").upper())} for ln in doc.get("lines") or []]
        return {"doc": {**doc, **purchase.options(doc, cfg), "lines": lines, "seller_short": fresh["seller_short"],
                        "po_amount": fresh["po_amount"]}, "saved": True}

    def save_purchase(self, by: str, payload) -> dict:
        by = edits.clean_name(by)
        with self.store.lock, self.purchases.lock:
            meta, orders, _ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            by_key = {edits.order_key(o): o for o in orders}
            doc = purchase.build(payload, by_key, purchase.load_config(self.data))
            saved = self.purchases.load()
            old = saved.get(doc["no"])
            short = purchase.seller_short(by_key[doc["key"]])
            at = edits.now_iso()
            saved[doc["no"]] = {**doc, "seller_short": short, "saved_at": at, "saved_by": by}
            self.purchases.save(saved)
            if payload.get("remember") is not False:  # 命令行（purchase_cli.py）供方是指定的，不用学，免得把 PO 上写的那家记成它的简称
                self.purchases.remember_vendor(doc["seller"], short, {k: doc[k] for k in ("price_mode", "show_taxed")})
            if not old or old.get("key") != doc["key"]:
                self.store.append_history({"at": at, "by": by, "key": doc["key"], "action": "purchase", "no": doc["no"]})
        return saved[doc["no"]]

    def asset_path(self, kind: str) -> Path | None:
        for ext in ASSET_TYPES:
            p = self.data / "assets" / f"{kind}{ext}"
            if p.is_file():
                return p
        return None

    def asset_kinds(self) -> set[str]:
        return {*ASSET_KINDS, SIGN_ASSET, *[e["seal"] for e in customs.load_config(self.data)["exporters"] if e["seal"]]}

    def save_asset(self, kind: str, data: bytes) -> None:
        if kind not in self.asset_kinds():
            raise EditError("只能传 logo、公章或买方签名")
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            ext = ".png"
        elif data.startswith(b"\xff\xd8\xff"):
            ext = ".jpg"
        else:
            raise EditError("只收 PNG 或 JPG 图片（公章最好是透明底的 PNG）")
        d = self.data / "assets"
        d.mkdir(exist_ok=True)
        edits.write_bytes_atomic(d / f"{kind}{ext}", data)
        for other in ASSET_TYPES:
            if other != ext:
                (d / f"{kind}{other}").unlink(missing_ok=True)

    def purchase_doc(self, no: str) -> dict:
        """存过的一张采购订单（/?print=<订单编号> 打印页用）。"""
        doc = self.purchases.load().get(no)
        if not doc:
            raise EditError("找不到这张采购订单", 404)
        return {**doc, **purchase.options(doc, purchase.load_config(self.data))}

    def purchase_file(self, no: str) -> tuple[str, bytes]:
        doc = self.purchase_doc(no)
        cfg = purchase.load_config(self.data)
        short = str(doc.get("seller_short") or "").strip()
        images = {k: p.read_bytes() for k in ASSET_KINDS if (p := self.asset_path(k))}
        return f"采购订单-{no}{'-' + short if short else ''}.xlsx", purchase_xlsx.render(doc, cfg, images)

    # ---- 做报关单据（customs.py）：只给有编辑权限的人
    def _master_parts(self, cfg: dict) -> dict[str, dict]:
        """报价主表里每个 P/N 的材质、尺寸、工艺；主表默认和 pricompare 的 config.json 在同一个文件夹，读不到就当查不到。"""
        return self.master.lookup(Path(cfg["master"]).expanduser() if cfg["master"] else self.password_from.parent / "master.json")

    def customs_draft(self, keys: list[str]) -> dict:
        """新做一票时的默认内容：选的几个 PO 的零件，按报价主表的材质分好项。"""
        keys = list(dict.fromkeys(k for k in keys if k))
        if not 0 < len(keys) <= customs.MAX_ORDERS:
            raise EditError(f"一票要选 1 到 {customs.MAX_ORDERS} 个 PO")
        _meta, orders, _ed = self._merged()
        cfg = customs.load_config(self.data)
        picked = [self._find(orders, k) for k in keys]
        return {"doc": customs.draft(picked, cfg, self._master_parts(cfg), self.customs.history(), dt.date.today().isoformat()), "saved": False}

    def customs_doc(self, did: str) -> dict:
        doc = self.customs.load().get(did)
        if not doc:
            raise EditError("找不到这票报关单据", 404)
        return doc

    def customs_open(self, did: str) -> dict:
        """打开存过的一票接着改：补上合同号这些的可选项，还有每个 P/N 以前申报过的名称、单价、净重。"""
        doc = self.customs_doc(did)
        _meta, orders, _ed = self._merged()
        by_key = {edits.order_key(o): o for o in orders}
        hist = self.customs.history()
        lines = [{**ln, "parts": [{**p, "hist": hist.get(str(p.get("pn") or "").upper())} for p in ln["parts"]]} for ln in doc["lines"]]
        return {"doc": {**doc, "lines": lines, "choices": customs.header_choices([by_key[o["key"]] for o in doc["orders"] if o["key"] in by_key])}, "saved": True}

    def save_customs(self, by: str, payload) -> dict:
        """存一票，没填完也能存；没有编号的是新的一票。返回的 lack 是还缺什么，都齐了才能导出、打印。"""
        by = edits.clean_name(by)
        with self.store.lock, self.customs.lock:
            meta, orders, _ed = self._merged()
            if "edit_error" in meta:
                raise EditError(meta["edit_error"], 500)
            cfg = customs.load_config(self.data)
            doc = customs.build(payload, {edits.order_key(o): o for o in orders}, cfg)
            lack = customs.problems(doc, cfg)
            saved = self.customs.load()
            old = saved.get(doc["id"])
            if doc["id"] and not old:
                raise EditError("这票已经被删了，请重新做", 404)
            if not doc["id"]:
                doc["id"] = self.customs.next_id(saved, dt.date.today().isoformat(), cfg["id_prefix"])
            at = edits.now_iso()
            saved[doc["id"]] = {**doc, "complete": not lack, "saved_at": at, "saved_by": by}
            self.customs.save(saved)
            before = {o.get("key") for o in (old or {}).get("orders") or []}
            for o in doc["orders"]:
                if o["key"] not in before:
                    self.store.append_history({"at": at, "by": by, "key": o["key"], "action": "customs", "no": doc["awb"] or doc["id"]})
        return {**saved[doc["id"]], "lack": lack, "name": customs.file_name(doc)}

    def delete_customs(self, by: str, did: str) -> None:
        by = edits.clean_name(by)
        with self.store.lock, self.customs.lock:
            saved = self.customs.load()
            doc = saved.pop(did, None)
            if not doc:
                raise EditError("找不到这票报关单据", 404)
            self.customs.save(saved)
            for o in doc["orders"]:
                self.store.append_history({"at": edits.now_iso(), "by": by, "key": o["key"], "action": "customs_delete", "no": doc["awb"] or did})

    def customs_ready(self, did: str) -> tuple[dict, dict, dict[str, Path]]:
        """要导出 / 打印的一票：(单据, 配置, 图片)；还缺东西的不出。"""
        doc, cfg = self.customs_doc(did), customs.load_config(self.data)
        lack = customs.problems(doc, cfg)
        if lack:
            raise EditError("还不能导出：" + "；".join(lack[:6]) + ("…" if len(lack) > 6 else ""), 409)
        seal = next(e["seal"] for e in cfg["exporters"] if e["key"] == doc["exporter"])
        paths = {k: self.asset_path(kind) for k, kind in (("seal", seal), ("sign", SIGN_ASSET)) if kind}
        return doc, cfg, {k: p for k, p in paths.items() if p}

    def customs_file(self, did: str) -> tuple[str, bytes]:
        doc, cfg, paths = self.customs_ready(did)
        return f"{customs.file_name(doc)}.xlsx", customs_form.render_xlsx(doc, cfg, {k: p.read_bytes() for k, p in paths.items()})

    def customs_print(self, did: str) -> dict:
        """打印页：四张表的 HTML 和默认文件名。"""
        doc, cfg, paths = self.customs_ready(did)
        src = {k: f"/assets/{p.stem}?v={int(p.stat().st_mtime)}" for k, p in paths.items()}
        return {"html": customs_form.render_html(doc, cfg, {k: p.read_bytes() for k, p in paths.items()}, src), "name": customs.file_name(doc)}

    def _overrides(self) -> dict:
        try:
            ov = json.loads((self.data / "overrides.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return {str(k): v for k, v in ov.items() if not str(k).startswith("_")} if isinstance(ov, dict) else {}

    # ---- 编辑密码（data/config.json，只存哈希）
    def _config(self) -> dict:
        try:
            cfg = json.loads((self.data / "config.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return cfg if isinstance(cfg, dict) else {}

    def edit_hash(self) -> str:
        pw = self._config().get("edit_password")
        return pw if isinstance(pw, str) else ""

    def set_edit_password(self, password: str) -> None:
        cfg = self._config()
        cfg["edit_password"] = hash_password(password)
        write_atomic(self.data / "config.json", json.dumps(cfg, ensure_ascii=False, indent=1), mode=0o600)

    def log_access(self, event: str, req: "Handler") -> None:
        now = dt.datetime.now().astimezone()
        rec = {
            "t": now.isoformat(timespec="seconds"),
            "event": event,
            "via": "cloudflare" if req.public else "local",
            "ip": req.header("cf-connecting-ip") or req.client_address[0],
            "country": req.header("cf-ipcountry"),
            "ua": req.header("user-agent")[:300],
        }
        w = req.who() if req.public else None
        if w is not None:
            rec["user"] = w["email"]
        d = self.data / "access"
        try:
            d.mkdir(exist_ok=True)
            with self.lock, open(d / f"{now:%Y-%m}.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError:
            pass


# ---------------------------------------------------------------- 登录页（服务自己出，不依赖 static/）

def not_listed_page(email: str) -> str:
    """邮箱过了 Cloudflare 验证、但名单上没开 PO 页时出的页面；「换个邮箱」走 Cloudflare Access 的退出地址。"""
    return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PO 跟单</title>
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1f2329}}
main{{background:#fff;padding:32px 28px;border-radius:10px;box-shadow:0 2px 12px rgba(0,0,0,.08);width:min(360px,calc(100vw - 32px));box-sizing:border-box}}
h1{{font-size:18px;margin:0 0 16px}} p{{font-size:15px;line-height:1.6;margin:0 0 12px;word-break:break-all}} a{{color:#3370ff}}
</style></head><body><main>
<h1>PO 跟单</h1>
<p>邮箱 <b>{html.escape(email)}</b> 还没有开通这个网页。</p>
<p>请联系管理员开通，或者 <a href="/cdn-cgi/access/logout">换个邮箱登录</a>。</p>
</main></body></html>
"""


def login_page(error: str = "") -> str:
    msg = f'<p class="err">{html.escape(error)}</p>' if error else ""
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>PO 跟单</title>
<style>
  body {{ margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #f5f6f8; color: #1f2329; }}
  form {{ background: #fff; padding: 32px 28px; border-radius: 10px; box-shadow: 0 2px 12px rgba(0,0,0,.08);
    width: min(320px, calc(100vw - 32px)); box-sizing: border-box; }}
  h1 {{ font-size: 18px; margin: 0 0 6px; }}
  .sub {{ font-size: 13px; color: #8a8f99; margin: 0 0 20px; }}
  input {{ width: 100%; box-sizing: border-box; font-size: 16px; padding: 10px 12px; border: 1px solid #d0d3d9; border-radius: 6px; }}
  button {{ margin-top: 14px; width: 100%; font-size: 16px; padding: 10px; border: 0; border-radius: 6px; background: #3370ff; color: #fff; cursor: pointer; }}
  .err {{ color: #d83931; font-size: 14px; margin: 12px 0 0; }}
  @media (prefers-color-scheme: dark) {{
    body {{ background: #1b1c1f; color: #e8e9eb; }}
    form {{ background: #26272b; box-shadow: none; }}
    input {{ background: #1b1c1f; color: #e8e9eb; border-color: #44464d; }}
  }}
</style>
</head>
<body>
<form method="post" action="/login">
  <h1>PO 跟单</h1>
  <p class="sub">和报价页同一个密码</p>
  <input type="password" name="password" placeholder="密码" autocomplete="current-password" autofocus required />
  <button type="submit">进入</button>
  {msg}
</form>
</body>
</html>
"""


# ---------------------------------------------------------------- 请求处理

class Handler(BaseHTTPRequestHandler):
    server_version = "po-tracker"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    app: App  # 由 make_server 设置

    # ---- 小工具
    def header(self, name: str) -> str:
        return (self.headers.get(name) or "").strip()

    @property
    def host(self) -> str:
        h = self.header("host").lower()
        if h.startswith("["):
            return h[1:].split("]", 1)[0]
        return h.rsplit(":", 1)[0] if h.count(":") == 1 else h

    @property
    def public(self) -> bool:
        """经 Cloudflare（或任何代理）来的：带 cf-* / tailscale-* 头，或 Host 不是本机名。"""
        if self.host not in LOCAL_HOSTS:
            return True
        return any(k.lower().startswith(("cf-", "tailscale-")) for k in self.headers.keys())

    def cookie(self, name: str) -> str:
        token = ""
        for part in self.header("cookie").split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                token = v
        return token

    def who(self) -> dict | None:
        """经 Cloudflare 邮箱登录进来的人（每个请求算一次；同一连接上的下一个请求在 do_GET/do_POST 开头清掉）。"""
        if getattr(self, "_who_line", None) != self.requestline:
            self._who_line = self.requestline
            token = self.header(cf_access.JWT_HEADER)
            self._who = self.app.access_login(token) if self.public and token and self.host in self.app.hosts else None
        return self._who

    def authed(self) -> bool:
        if not self.public:
            return True
        w = self.who()
        if w is not None:
            return bool(w.get("po"))
        return check_session(self.cookie(COOKIE), self.app.key, self.app.password_hash())

    def editor(self) -> bool:
        """能在网页上改东西：本机直接访问，名单上 po 是 editor 的人，或者输过编辑密码（po_edit cookie）。"""
        if not self.public:
            return True
        w = self.who()
        if w is not None:
            return w.get("po") == "editor"
        return self.authed() and check_session(self.cookie(EDIT_COOKIE), self.app.key, self.app.edit_hash())

    def send(self, status: int, body: bytes | str, ctype: str = "text/html; charset=utf-8",
             headers: dict[str, str] | None = None) -> None:
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if "Cache-Control" not in (headers or {}):
            self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.send_header("Content-Security-Policy", CSP)
        if self.command == "POST":  # 提前拒绝时请求体可能没读完，不能在同一连接上接着读
            self.send_header("Connection", "close")
        for k, v in (headers or {}).items():
            for one in v if isinstance(v, list) else [v]:
                self.send_header(k, one)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def redirect(self, location: str, status: int = 303, headers: dict[str, str] | None = None) -> None:
        self.send(status, "", headers={"Location": location, **(headers or {})})

    def cookie_header(self, token: str, max_age: int, name: str = COOKIE) -> str:
        secure = "; Secure" if self.public else ""
        return f"{name}={token}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}"

    def log_message(self, fmt, *args):  # 只记错误，正常访问记在 access/
        pass

    def log_error(self, fmt, *args):
        sys.stderr.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {fmt % args}\n")

    # ---- 入口检查：本机连接、域名、http→https
    def gate(self) -> bool:
        if self.client_address[0] not in LOOPBACK:
            self.send(403, "forbidden", "text/plain; charset=utf-8")
            return False
        if self.public and self.host not in self.app.hosts:
            self.send(421, "unknown host", "text/plain; charset=utf-8")
            return False
        if self.public and self.header("x-forwarded-proto").lower() == "http":
            self.redirect(f"https://{self.host}{self.path}", 308)
            return False
        w = self.who()
        if w is not None and not w.get("po"):
            self.app.log_access("access_not_listed", self)
            if urlsplit(self.path).path.startswith("/api/") or self.command == "POST":
                self.json_reply(403, {"error": "这个邮箱还没有开通 PO 页"})
            else:
                self.send(403, not_listed_page(w["email"]))
            return False
        return True

    # ---- 方法
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        self._who_line = None
        path = urlsplit(self.path).path
        if path == "/healthz":
            return self.send(200, "ok", "text/plain; charset=utf-8")
        if not self.gate():
            return
        if path == "/robots.txt":
            return self.send(200, "User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8")
        if path == "/login":
            if self.public and self.authed():
                return self.redirect("/")
            self.app.log_access("login_page", self)
            return self.send(200, login_page())
        if path == "/logout":
            return self.logout()
        if not self.authed():
            if path.startswith("/api/"):
                return self.send(401, json.dumps({"error": "需要登录"}, ensure_ascii=False), "application/json; charset=utf-8")
            return self.redirect("/login")
        if path in ("/", "/index.html"):
            self.app.log_access("page", self)
            return self.static("index.html")
        if path == "/api/orders":
            doc = self.app.orders()
            doc["meta"]["server_time"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
            doc["meta"]["can_logout"] = self.public
            doc["meta"]["can_edit"] = self.editor()
            doc["meta"]["edit_ready"] = bool(self.app.edit_hash())
            doc["meta"]["edit_local"] = not self.public
            w = self.who()
            if w is not None:  # 邮箱登录：权限按名单，不用编辑密码；「你的名字」默认填名单上的名字
                doc["meta"]["via_access"] = True
                doc["meta"]["me"] = w.get("name") or w["email"]
            if doc["meta"]["can_edit"]:
                self.app.invoice_extras(doc)
            body = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
            return self.send(200, body, "application/json; charset=utf-8")
        if path == "/api/invoice/xlsx":
            if not self.editor():
                return self.json_reply(403, {"error": "需要编辑密码"})
            no = (parse_qs(urlsplit(self.path).query).get("no") or [""])[0]
            try:
                name, data = self.app.invoice_file(no)
            except EditError as e:
                return self.json_reply(e.status, {"error": str(e)})
            self.app.log_access("invoice_xlsx", self)
            return self.send(200, data, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             {"Content-Disposition": f'attachment; filename="{name}"'})
        if path in ("/api/purchase/draft", "/api/purchase/doc", "/api/purchase/xlsx"):
            return self.purchase_get(path)
        if path in ("/api/customs/draft", "/api/customs/doc", "/api/customs/print", "/api/customs/xlsx"):
            return self.customs_get(path)
        if path in FONT_FILES:
            return self.font(path)
        if path.startswith("/assets/"):
            if not self.editor():  # 公章图片只给能做采购订单、报关单据的人
                return self.send(403, "forbidden", "text/plain; charset=utf-8")
            if path[len("/assets/"):] not in self.app.asset_kinds():
                return self.send(404, "not found", "text/plain; charset=utf-8")
            p = self.app.asset_path(path[len("/assets/"):])
            if not p:
                return self.send(404, "not found", "text/plain; charset=utf-8")
            return self.send(200, p.read_bytes(), ASSET_TYPES[p.suffix], {"Cache-Control": "private, max-age=2592000"})  # 网址带 ?v=改动时间
        if path.startswith("/static/"):
            return self.static(path[len("/static/"):])
        return self.send(404, "not found", "text/plain; charset=utf-8")

    def purchase_get(self, path: str) -> None:
        if not self.editor():
            return self.json_reply(403, {"error": "需要编辑密码"})
        q = parse_qs(urlsplit(self.path).query)
        try:
            if path == "/api/purchase/draft":
                return self.json_reply(200, self.app.purchase_draft((q.get("key") or [""])[0]))
            if path == "/api/purchase/doc":
                return self.json_reply(200, {"doc": self.app.purchase_doc((q.get("no") or [""])[0])})
            name, data = self.app.purchase_file((q.get("no") or [""])[0])
        except EditError as e:
            return self.json_reply(e.status, {"error": str(e)})
        self.app.log_access("purchase_xlsx", self)
        return self.send_xlsx(name, data, (q.get("no") or [""])[0])

    def send_xlsx(self, name: str, data: bytes, ascii_stem: str) -> None:
        ascii_name = re.sub(r"[^A-Za-z0-9_.-]", "", ascii_stem) + ".xlsx"  # 老浏览器只认这个
        return self.send(200, data, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                         {"Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"})

    def customs_get(self, path: str) -> None:
        if not self.editor():
            return self.json_reply(403, {"error": "需要编辑密码"})
        q = parse_qs(urlsplit(self.path).query)
        did = (q.get("id") or [""])[0]
        try:
            if path == "/api/customs/draft":
                return self.json_reply(200, self.app.customs_draft(q.get("key") or []))
            if path == "/api/customs/doc":
                return self.json_reply(200, self.app.customs_open(did))
            if path == "/api/customs/print":
                out = self.app.customs_print(did)
                self.app.log_access("customs_print", self)
                return self.json_reply(200, out)
            name, data = self.app.customs_file(did)
        except EditError as e:
            return self.json_reply(e.status, {"error": str(e)})
        self.app.log_access("customs_xlsx", self)
        return self.send_xlsx(name, data, did)

    def do_POST(self):
        self._who_line = None
        path = urlsplit(self.path).path
        if not self.gate():
            return
        if path == "/logout":
            return self.logout()
        if path in API_POST:
            return self.api_post(path)
        if path != "/login":
            return self.send(404, "not found", "text/plain; charset=utf-8")
        try:
            n = int(self.header("content-length") or "0")
        except ValueError:
            n = 0
        if n <= 0 or n > 4096:
            return self.send(400, login_page("请求不对，请重试"))
        form = parse_qs(self.rfile.read(n).decode("utf-8", "replace"))
        password = (form.get("password") or [""])[0]
        if self.app.locked_out():
            self.app.log_access("login_locked", self)
            return self.send(429, login_page("试错次数太多，请 10 分钟后再试"))
        stored = self.app.password_hash()
        if not stored:
            return self.send(503, login_page("还没有设置密码"))
        if not password or not verify_password(password, stored):
            self.app.note_fail()
            self.app.log_access("login_fail", self)
            return self.send(401, login_page("密码不对"))
        self.app.log_access("login_ok", self)
        token = make_session(self.app.key, stored)
        self.redirect("/", headers={"Set-Cookie": self.cookie_header(token, SESSION_MAX_AGE)})

    def json_reply(self, status: int, obj: dict, headers: dict | None = None) -> None:
        self.send(status, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8", headers)

    def logout(self) -> None:
        # 邮箱登录的退出要走 Cloudflare Access 的退出地址，否则下一次请求又带着凭证进来了
        target = "/cdn-cgi/access/logout" if self.who() is not None else "/login"
        self.redirect(target, headers={"Set-Cookie": [self.cookie_header("", 0), self.cookie_header("", 0, EDIT_COOKIE)]})

    def read_json(self, limit: int = MAX_JSON) -> dict | None:
        """网页发来的 JSON；不合规时已经回了错误，返回 None。"""
        origin = self.header("origin")
        if origin and (urlsplit(origin).hostname or "").lower() != self.host:
            self.json_reply(403, {"error": "来源不对"})
            return None
        if not self.header("content-type").lower().startswith("application/json"):
            self.json_reply(415, {"error": "要 JSON"})
            return None
        try:
            n = int(self.header("content-length") or "0")
        except ValueError:
            n = -1
        if not 0 < n <= limit:
            self.json_reply(413 if n > limit else 400, {"error": "请求不对"})
            return None
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            body = None
        if not isinstance(body, dict):
            self.json_reply(400, {"error": "请求不对"})
            return None
        return body

    def api_post(self, path: str) -> None:
        if not self.authed():
            return self.json_reply(401, {"error": "需要先登录"})
        if path == "/api/edit-logout":
            return self.json_reply(200, {"ok": True}, {"Set-Cookie": self.cookie_header("", 0, EDIT_COOKIE)})
        if path == "/api/purchase/asset":
            return self.upload_asset()
        body = self.read_json(MAX_JSON_CUSTOMS if path == "/api/customs/save" else MAX_JSON)
        if body is None:
            return
        if path == "/api/edit-login":
            return self.edit_login(body)
        if not self.editor():
            return self.json_reply(403, {"error": "需要编辑密码（点右上角「编辑」）"})
        if path == "/api/purchase/save":
            try:
                doc = self.app.save_purchase(body.get("by"), body.get("purchase"))
            except EditError as e:
                return self.json_reply(e.status, {"error": str(e)})
            self.app.log_access("purchase_save", self)
            return self.json_reply(200, {"ok": True, "purchase": doc})
        if path in ("/api/customs/save", "/api/customs/delete"):
            try:
                if path == "/api/customs/delete":
                    self.app.delete_customs(body.get("by"), str(body.get("id") or ""))
                    out = {"ok": True}
                else:
                    out = {"ok": True, "customs": self.app.save_customs(body.get("by"), body.get("customs"))}
            except EditError as e:
                return self.json_reply(e.status, {"error": str(e)})
            self.app.log_access(path[len("/api/"):].replace("/", "_"), self)
            return self.json_reply(200, out)
        if path == "/api/invoice/save":
            try:
                inv = self.app.save_invoice(body.get("by"), body.get("invoice"))
            except EditError as e:
                return self.json_reply(e.status, {"error": str(e)})
            self.app.log_access("invoice_save", self)
            return self.json_reply(200, {"ok": True, "invoice": inv})
        try:
            if path == "/api/order/update":
                rec = self.app.update_order(str(body.get("key", "")), body.get("by"), body.get("changes"), body.get("note"))
            elif path == "/api/order/add":
                rec = self.app.add_order(body.get("by"), body.get("order"))
            else:
                rec = self.app.delete_order(str(body.get("key", "")), body.get("by"))
        except EditError as e:
            return self.json_reply(e.status, {"error": str(e)})
        self.app.log_access(f"edit_{rec['action']}", self)
        return self.json_reply(200, {"ok": True, "record": rec})

    def upload_asset(self) -> None:
        """POST /api/purchase/asset?kind=logo|seal|seal-xx|buyer-sign，请求体就是图片本身。"""
        if not self.editor():
            return self.json_reply(403, {"error": "需要编辑密码（点右上角「编辑」）"})
        origin = self.header("origin")
        if origin and (urlsplit(origin).hostname or "").lower() != self.host:
            return self.json_reply(403, {"error": "来源不对"})
        try:
            n = int(self.header("content-length") or "0")
        except ValueError:
            n = -1
        if not 0 < n <= MAX_ASSET:
            return self.json_reply(413 if n > MAX_ASSET else 400, {"error": "图片要小于 3 MB"})
        kind = (parse_qs(urlsplit(self.path).query).get("kind") or [""])[0]
        try:
            self.app.save_asset(kind, self.rfile.read(n))
        except EditError as e:
            return self.json_reply(e.status, {"error": str(e)})
        self.app.log_access(f"purchase_asset_{kind}", self)
        return self.json_reply(200, {"ok": True})

    def edit_login(self, body: dict) -> None:
        if self.app.locked_out():
            self.app.log_access("edit_login_locked", self)
            return self.json_reply(429, {"error": "试错次数太多，请 10 分钟后再试"})
        stored = self.app.edit_hash()
        if not stored:
            return self.json_reply(503, {"error": "还没有设编辑密码，请 Zane 在 Mac 上设一下"})
        password = body.get("password")
        if not isinstance(password, str) or not password or not verify_password(password, stored):
            self.app.note_fail()
            self.app.log_access("edit_login_fail", self)
            return self.json_reply(403, {"error": "编辑密码不对"})
        self.app.log_access("edit_login_ok", self)
        token = make_session(self.app.key, stored)
        return self.json_reply(200, {"ok": True}, {"Set-Cookie": self.cookie_header(token, SESSION_MAX_AGE, EDIT_COOKIE)})

    def font(self, path: str) -> None:
        """采购订单打印用的等线字体：微软的字体不能放进公开仓库，只在 Mac 的 data/fonts/ 里有；没有就 404，浏览器用本机字体。"""
        p = self.app.data / "fonts" / FONT_FILES[path]
        if not p.is_file():
            return self.send(404, "not found", "text/plain; charset=utf-8")
        self.send(200, p.read_bytes(), FONT_TYPES[p.suffix], {"Cache-Control": "private, max-age=2592000"})

    def static(self, name: str) -> None:
        p = (STATIC / name).resolve()
        if STATIC.resolve() not in p.parents or not p.is_file() or p.suffix not in STATIC_TYPES:
            return self.send(404, "not found", "text/plain; charset=utf-8")
        self.send(200, p.read_bytes(), STATIC_TYPES[p.suffix])


def make_server(app: App, port: int) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"app": app})
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    srv.daemon_threads = True
    return srv


def set_edit_password_cli(argv: list[str]) -> None:
    ap = argparse.ArgumentParser(prog="po_server.py set-edit-password", description="设置在网页上改状态用的编辑密码（只存哈希）")
    ap.add_argument("--data", type=Path, required=True)
    a = ap.parse_args(argv)
    pw = getpass.getpass("新的编辑密码：")
    if len(pw) < 6:
        raise SystemExit("太短了，至少 6 个字符")
    if getpass.getpass("再输一次：") != pw:
        raise SystemExit("两次不一样，没有保存")
    App(a.data.expanduser(), Path("/nonexistent"), []).set_edit_password(pw)
    print("已保存。跟单的人在页面右上角点「编辑」，输这个密码就能改（30 天内不用再输）。")


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["set-edit-password"]:
        return set_edit_password_cli(argv[1:])
    ap = argparse.ArgumentParser(description="PO 跟单列表页服务")
    ap.add_argument("--port", type=int, default=8792)
    ap.add_argument("--data", type=Path, required=True, help="数据目录（orders.json、overrides.json、session.key、access/）")
    ap.add_argument("--password-from", type=Path, required=True, help="pricompare 的 config.json（读其中的 password 哈希）")
    ap.add_argument("--host", action="append", default=[], help="允许的对外域名，可写多次，如 po.kvstek.com")
    a = ap.parse_args(argv)
    app = App(a.data.expanduser(), a.password_from.expanduser(), a.host)
    srv = make_server(app, a.port)
    sys.stderr.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} po-tracker 启动 127.0.0.1:{a.port} 域名 {sorted(app.hosts)}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
