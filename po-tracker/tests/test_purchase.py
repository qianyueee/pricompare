"""做采购订单（purchase.py、purchase_xlsx.py、po_server 的接口）的测试。数据都是假的。"""
import http.client
import io
import json
import shutil
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from urllib.parse import quote, urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import po_server  # noqa: E402
import purchase  # noqa: E402
import purchase_xlsx  # noqa: E402
import invoice_xlsx  # noqa: E402
from edits import EditError  # noqa: E402
import test_server as ts  # noqa: E402

CF, HOST, PW = ts.CF, ts.HOST, ts.PW
CFG = {**purchase.load_config(Path("/nonexistent")),
       "buyer": {"name": "测试买方公司", "lines": ["地址：某路 1 号", "电话：000"]},
       "ship_to": {"name": "测试买方公司", "lines": ["地址：某路 1 号"]}}
ORDER = {"po": "90010", "supplier": "凯阔", "sub_vendor": "甲厂", "due_date": "2026-12-01", "customer_po": "", "amount": 678,
         "lines": [{"pn": "P-1", "rev": "A", "desc": "PART ONE", "qty": 2, "unit_price": 226, "customer_line": "10"},
                   {"pn": "P-2", "qty": 1, "amount": 226}]}
INCL, EX = "价格说明：以上单价均为含税价（含13%增值税）。", "价格说明：以上单价均为未税价。"
VENDORS = [{"name": "某某甲厂精密有限公司", "lines": ["地址：甲路 2 号", "税号：TEST123"], "names": []}]


def png(w=4, h=2):
    """一张 w×h 的小 PNG（假图）。"""
    import struct
    import zlib

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))

    raw = b"".join(b"\x00" + b"\xff\x00\x00\x80" * w for _ in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


JPEG = bytes.fromhex("ffd8ffe000104a46494600010100000100010000ffc0000b080003000501011100ffd9")  # 5×3 的 JPEG 头


class UpperTest(unittest.TestCase):
    def test_amount_in_words(self):
        cases = {2400: "人民币贰仟肆佰元整", 2712: "人民币贰仟柒佰壹拾贰元整", 18260.8: "人民币壹万捌仟贰佰陆拾元捌角",
                 10010: "人民币壹万零壹拾元整", 100.05: "人民币壹佰元零伍分", 0: "人民币零元整", 0.5: "人民币伍角",
                 100000001: "人民币壹亿零壹元整", 1000100: "人民币壹佰万零壹佰元整", 1010.1: "人民币壹仟零壹拾元壹角"}
        for x, want in cases.items():
            self.assertEqual(purchase.rmb_upper(x), want, x)


class DraftTest(unittest.TestCase):
    def test_draft_from_order(self):
        d = purchase.draft(ORDER, CFG, VENDORS, "2026-11-16")
        self.assertEqual((d["key"], d["no"], d["date"], d["due"], d["customer_po"]),
                         ("90010|凯阔", "PO-90010", "2026-11-16", "2026-12-01", "待定 (TBD)"))
        self.assertEqual(d["seller"]["name"], "某某甲厂精密有限公司")  # 简称是全称的一部分 → 带出存过的供方
        self.assertEqual(d["seller_short"], "甲厂")
        # 含税单价 ÷ 1.13：226 → 200；没有单价的用金额 ÷ 数量
        self.assertEqual([(ln["line"], ln["pn"], ln["qty"], ln["price"]) for ln in d["lines"]],
                         [("10", "P-1", "2", "200"), ("", "P-2", "1", "200")])
        self.assertIn("PO-90010", " ".join(d["terms"]))

    def test_customer_po(self):
        self.assertEqual(purchase.customer_po_text({"customer_po": "TBD 3"}, "待定"), "待定")
        self.assertEqual(purchase.customer_po_text({"customer_po": ""}, "待定"), "待定")
        self.assertEqual(purchase.customer_po_text({"customer_po": "C-X-01 / TBD"}, "待定"), "C-X-01 / TBD")

    def test_alias_follows_latest_choice(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            st = purchase.PurchaseStore(tmp)
            st.remember_vendor({"name": "甲公司", "lines": []}, "乙")
            st.remember_vendor({"name": "乙公司", "lines": ["x"]}, "乙")
            self.assertEqual([(v["name"], v["names"]) for v in st.vendors()], [("甲公司", []), ("乙公司", ["乙"])])
            self.assertEqual(purchase.find_vendor(st.vendors(), "乙")["name"], "乙公司")
        finally:
            shutil.rmtree(tmp)

    def test_seller_short(self):
        self.assertEqual(purchase.seller_short({"supplier": "凯阔"}), "")
        self.assertEqual(purchase.seller_short({"supplier": "兴华"}), "兴华")
        self.assertIsNone(purchase.find_vendor(VENDORS, ""))
        self.assertIsNone(purchase.find_vendor(VENDORS, "乙"))


def payload(**kw):
    p = {"key": "90010|凯阔", "no": "PO-90010", "date": "2026-11-16", "due": "2026-12-01", "customer_po": "待定 (TBD)",
         "seller": {"name": "某某甲厂精密有限公司", "lines": ["地址：甲路 2 号", ""]}, "ship_to": CFG["ship_to"], "tax_rate": "13",
         "lines": [{"line": "10", "pn": "P-1", "rev": "A", "desc": "PART ONE", "qty": "3", "price": "500"},
                   {"pn": "P-2", "qty": "3", "price": "200"}, {"pn": "P-3", "qty": "3", "price": "100"}],
         "terms": ["包装要求：防潮。", ""]}
    p.update(kw)
    return p


class BuildTest(unittest.TestCase):
    def test_amounts(self):
        doc = purchase.build(payload(), {"90010|凯阔": ORDER}, CFG)
        self.assertEqual((doc["total"], doc["taxed"], doc["qty_total"]), (2400, 2712, 9))
        self.assertEqual((doc["total_upper"], doc["taxed_upper"]), ("人民币贰仟肆佰元整", "人民币贰仟柒佰壹拾贰元整"))
        self.assertEqual([ln["amount"] for ln in doc["lines"]], [1500, 600, 300])
        self.assertEqual(doc["seller"]["lines"], ["地址：甲路 2 号"])
        self.assertEqual(doc["terms"], ["包装要求：防潮。"])

    def test_price_mode_and_taxed_row(self):
        orders = {"90010|凯阔": ORDER}
        doc = purchase.build(payload(), orders, CFG)  # 不带选项（旧网页）：税前价、要含税总计
        self.assertEqual((doc["price_mode"], doc["show_taxed"]), ("ex", True))
        # 税前价、不要含税总计那一行（兴华）：含税总计照样算
        doc = purchase.build(payload(show_taxed=False), orders, CFG)
        self.assertEqual((doc["price_mode"], doc["show_taxed"], doc["total"], doc["taxed"]), ("ex", False, 2400, 2712))
        # 税后价（ZTL 报的含税价）：总计就是含税价，那一行一定不出
        doc = purchase.build(payload(price_mode="incl", show_taxed=True), orders, CFG)
        self.assertEqual((doc["price_mode"], doc["show_taxed"], doc["total"], doc["taxed"]), ("incl", False, 2400, 2400))
        self.assertEqual(doc["taxed_upper"], "人民币贰仟肆佰元整")
        # 以前靠税率 0 去掉那一行的单子，不带选项时还是不出
        doc = purchase.build(payload(tax_rate="0"), orders, CFG)
        self.assertEqual((doc["show_taxed"], doc["taxed"]), (False, 2400))
        for kw in (dict(price_mode="gross"), dict(show_taxed="yes")):
            with self.assertRaises(EditError):
                purchase.build(payload(**kw), orders, CFG)

    def test_options_for_old_docs(self):
        self.assertEqual(purchase.options({"tax_rate": 13}), {"price_mode": "ex", "show_taxed": True})
        self.assertEqual(purchase.options({"tax_rate": 0}), {"price_mode": "ex", "show_taxed": False})
        self.assertEqual(purchase.options({"tax_rate": 13, "price_mode": "incl", "show_taxed": True}),
                         {"price_mode": "incl", "show_taxed": False})
        self.assertEqual(purchase.options({}, {**CFG, "price_mode": "incl"}), {"price_mode": "incl", "show_taxed": False})
        self.assertEqual(purchase.options({}, {**CFG, "show_taxed": False}), {"price_mode": "ex", "show_taxed": False})

    def test_draft_uses_vendor_options(self):
        d = purchase.draft(ORDER, CFG, [{**VENDORS[0], "price_mode": "incl", "show_taxed": False}], "2026-11-16")
        self.assertEqual((d["price_mode"], d["show_taxed"]), ("incl", False))
        self.assertEqual([ln["price"] for ln in d["lines"]], ["226", "226"])  # 直接用 PO 上的含税单价
        d = purchase.draft(ORDER, CFG, [{**VENDORS[0], "price_mode": "ex", "show_taxed": False}], "2026-11-16")
        self.assertEqual((d["price_mode"], d["show_taxed"], d["lines"][0]["price"]), ("ex", False, "200"))
        d = purchase.draft(ORDER, {**CFG, "price_mode": "incl"}, [], "2026-11-16")  # 没记过的供方按配置
        self.assertEqual((d["price_mode"], d["show_taxed"], d["lines"][0]["price"]), ("incl", False, "226"))

    def test_price_term(self):
        # Zane 12-21：新做的单条款最后一句说明单价含税还是未税，跟着这家供方的单价选项
        # Zane 12-23：第 5 条都写 13% 增值税；兴华（未税价、不出含税总计那一行）只写未税价
        def terms(**opts):
            return purchase.draft(ORDER, CFG, [{**VENDORS[0], **opts}], "2026-11-16")["terms"]
        self.assertEqual(terms(price_mode="incl", show_taxed=False)[4:], [INCL])
        self.assertEqual(terms(price_mode="ex", show_taxed=False)[4:], [EX])
        self.assertEqual(terms(price_mode="ex", show_taxed=True)[4:], ["价格说明：以上单价均为未税价，含税总计已含13%增值税。"])
        self.assertEqual(terms()[4:], ["价格说明：以上单价均为未税价，含税总计已含13%增值税。"])
        # 换选项、换税率：换掉原来自动加的（12-21 的旧写法也认），已经有的不重复加；自己写的不动
        incl = {"price_mode": "incl", "show_taxed": False}
        for old in (EX, "价格说明：以上单价均为含税价。", INCL.replace("13", "9"), INCL):
            t = purchase.with_price_term(["甲：一", old, "乙：二"], incl, 13, CFG)
            self.assertEqual(t, ["甲：一", "乙：二", INCL], old)
        self.assertEqual(purchase.with_price_term(["价格说明：单价含运费。"], incl, 13, CFG), ["价格说明：单价含运费。", INCL])
        self.assertEqual(purchase.price_term(incl, 0, CFG), INCL)  # 旧单税率写 0 的，按配置的税率写
        self.assertEqual(purchase.price_term(incl, "6.5%", CFG), INCL.replace("13", "6.5"))
        # 配置里写空 = 不加
        d = purchase.draft(ORDER, {**CFG, "price_terms": {"incl": "", "ex": "", "ex_taxed": ""}}, VENDORS, "2026-11-16")
        self.assertEqual(len(d["terms"]), len(CFG["terms"]))

    def test_price_terms_config(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            (tmp / "purchase.json").write_text(json.dumps({"price_terms": {"ex": "  价格：不含税。 ", "incl": None, "x": "y"}},
                                                          ensure_ascii=False), encoding="utf-8")
            cfg = purchase.load_config(tmp)
            self.assertEqual(cfg["price_terms"], {**purchase.DEFAULT_CONFIG["price_terms"], "ex": "价格：不含税。"})
            (tmp / "purchase.json").write_text(json.dumps({"price_terms": "坏的"}), encoding="utf-8")
            self.assertEqual(purchase.load_config(tmp)["price_terms"], purchase.DEFAULT_CONFIG["price_terms"])
        finally:
            shutil.rmtree(tmp)

    def test_bad_input(self):
        orders = {"90010|凯阔": ORDER}
        for kw, msg in ((dict(key="nope|x"), "找不到"), (dict(no="PO 1"), "订单编号"), (dict(date=""), "订单日期"),
                        (dict(seller={"name": ""}), "供方"), (dict(lines=[]), "至少"), (dict(tax_rate="x"), "税率"),
                        (dict(lines=[{"pn": "P", "qty": "0", "price": "1"}]), "数量"),
                        (dict(lines=[{"pn": "P", "qty": "1", "price": ""}]), "单价"),
                        (dict(lines=[{"pn": "", "desc": "", "qty": "1", "price": "1"}]), "物料编码")):
            with self.assertRaises(EditError) as cm:
                purchase.build(payload(**kw), orders, CFG)
            self.assertIn(msg, str(cm.exception), kw)


class XlsxTest(unittest.TestCase):
    def test_render(self):
        doc = purchase.build(payload(), {"90010|凯阔": ORDER}, CFG)
        data = purchase_xlsx.render(doc, CFG)
        z = zipfile.ZipFile(io.BytesIO(data))
        sheet = z.read("xl/worksheets/sheet1.xml").decode()
        self.assertIn("采 购 订 单", sheet)
        self.assertIn("需方：测试买方公司", sheet)
        self.assertIn("日期：2026年11月16日", sheet)  # 需方日期 = 订单日期
        self.assertIn("第 &amp;P 页", sheet)
        self.assertNotIn("<drawing", sheet)  # 没传 logo、公章就不放图
        self.assertNotIn("xl/drawings/drawing1.xml", z.namelist())
        self.assertIn("ROUND(I", sheet)
        self.assertIn("人民币贰仟柒佰壹拾贰元整", sheet)  # 大写公式带着算好的值
        self.assertIn("[DBNum2]", sheet)
        self.assertIn("<b/>", sheet)  # 供方名称粗体
        self.assertIn('name="PO-90010"', z.read("xl/workbook.xml").decode())
        self.assertIn("等线", z.read("xl/styles.xml").decode())

    def test_taxed_row_optional(self):
        def sheet(**kw):
            doc = purchase.build(payload(**kw), {"90010|凯阔": ORDER}, CFG)
            return zipfile.ZipFile(io.BytesIO(purchase_xlsx.render(doc, CFG))).read("xl/worksheets/sheet1.xml").decode()
        with_row = sheet()
        self.assertIn("含税总计", with_row)
        self.assertIn("ROUND(K", with_row)
        for kw in (dict(show_taxed=False), dict(price_mode="incl")):
            s = sheet(**kw)
            self.assertNotIn("含税总计", s, kw)
            self.assertNotIn("含税金额", s, kw)
            self.assertIn("合计金额（大写）：", s)
            self.assertIn("订单条款与备注说明", s)
            self.assertIn("人民币贰仟肆佰元整", s)
        # 存过的旧单（税率 0、没有选项）导出也不出那一行
        doc = {k: v for k, v in purchase.build(payload(tax_rate="0"), {"90010|凯阔": ORDER}, CFG).items() if k not in ("price_mode", "show_taxed")}
        s = zipfile.ZipFile(io.BytesIO(purchase_xlsx.render(doc, CFG))).read("xl/worksheets/sheet1.xml").decode()
        self.assertNotIn("含税总计", s)

    def test_logo_and_seal(self):
        doc = purchase.build(payload(), {"90010|凯阔": ORDER}, CFG)
        self.assertTrue(doc["seal"])  # 需方默认盖公章
        imgs = {"logo": png(8, 2), "seal": JPEG}
        z = zipfile.ZipFile(io.BytesIO(purchase_xlsx.render(doc, CFG, imgs)))
        self.assertIn('<drawing r:id="rId1"/>', z.read("xl/worksheets/sheet1.xml").decode())
        self.assertEqual(sorted(n for n in z.namelist() if n.startswith("xl/media/")), ["xl/media/image1.png", "xl/media/image2.jpeg"])
        drawing = z.read("xl/drawings/drawing1.xml").decode()
        self.assertIn('name="logo"', drawing)
        self.assertIn('name="公章"', drawing)
        self.assertIn(f'<xdr:ext cx="{round(42 * 4 * 12700)}" cy="{42 * 12700}"/>', drawing)  # logo 高 42 磅，按比例
        self.assertIn('<a:alphaModFix amt="92000"/>', drawing)
        self.assertIn("image/jpeg", z.read("[Content_Types].xml").decode())
        # 预览里去掉了公章：只剩 logo
        doc = purchase.build(payload(seal=False), {"90010|凯阔": ORDER}, CFG)
        self.assertFalse(doc["seal"])
        z = zipfile.ZipFile(io.BytesIO(purchase_xlsx.render(doc, CFG, imgs)))
        self.assertEqual([n for n in z.namelist() if n.startswith("xl/media/")], ["xl/media/image1.png"])
        self.assertNotIn("公章", z.read("xl/drawings/drawing1.xml").decode())
        # 没 logo：左上写公司名
        z = zipfile.ZipFile(io.BytesIO(purchase_xlsx.render(doc, CFG, {})))
        self.assertIn(">测试买方公司<", z.read("xl/worksheets/sheet1.xml").decode())

    def test_image_size(self):
        self.assertEqual(invoice_xlsx.image_size(png(7, 3)), (7, 3))
        self.assertEqual(invoice_xlsx.image_size(JPEG), (5, 3))
        self.assertEqual(invoice_xlsx.image_size(b"junk"), (1, 1))


class PurchaseApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.data = self.tmp / "data"
        self.cfg = self.tmp / "config.json"
        self.cfg.write_text(json.dumps({"password": po_server.hash_password(PW)}), encoding="utf-8")
        self.data.mkdir()
        (self.data / "orders.json").write_text(json.dumps({"orders": [ORDER]}, ensure_ascii=False), encoding="utf-8")
        (self.data / "purchase.json").write_text(json.dumps({"buyer": CFG["buyer"], "ship_to": CFG["ship_to"]}, ensure_ascii=False),
                                                 encoding="utf-8")
        self.app = po_server.App(self.data, self.cfg, [HOST])
        self.srv = po_server.make_server(self.app, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp)

    def post(self, obj, headers=None):
        h = {"Host": "localhost", **(headers or {}), "Content-Type": "application/json"}
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("POST", "/api/purchase/save", body=json.dumps(obj).encode(), headers=h)
        r = c.getresponse()
        doc = json.loads(r.read() or b"{}")
        c.close()
        return r, doc

    def get_json(self, path, headers=None):
        r, body = ts.ServerTest.req(self, "GET", path, headers or {"Host": "localhost"})
        return r, json.loads(body or b"{}")

    def test_draft_save_download(self):
        key = quote("90010|凯阔")
        r, d = self.get_json(f"/api/purchase/draft?key={key}")
        self.assertEqual(r.status, 200, d)
        self.assertFalse(d["saved"])
        self.assertEqual(d["doc"]["seller"]["name"], "")  # 还没记过这家
        r, doc = self.post({"by": "小王", "purchase": payload()})
        self.assertEqual(r.status, 200, doc)
        self.assertEqual((doc["purchase"]["taxed"], doc["purchase"]["saved_by"], doc["purchase"]["seller_short"]), (2712, "小王", "甲厂"))
        # 记下了供方；再打开就是存过的这张，带着含税单价对照
        r, d = self.get_json(f"/api/purchase/draft?key={key}")
        self.assertTrue(d["saved"])
        self.assertEqual(d["doc"]["lines"][0]["price_incl"], 226)
        vend = json.loads((self.data / "purchase_vendors.json").read_text(encoding="utf-8"))["vendors"]
        self.assertEqual(vend, [{"name": "某某甲厂精密有限公司", "names": ["甲厂"], "lines": ["地址：甲路 2 号"],
                                 "price_mode": "ex", "show_taxed": True}])
        r, orders_doc = self.get_json("/api/orders")
        o = orders_doc["orders"][0]
        self.assertEqual(o["purchased"], [{"no": "PO-90010", "date": "2026-11-16"}])
        self.assertEqual(o["history"][0]["action"], "purchase")
        self.assertEqual(orders_doc["meta"]["purchase"]["vendors"][0]["name"], "某某甲厂精密有限公司")
        self.assertEqual(orders_doc["meta"]["purchase"]["price_terms"], purchase.DEFAULT_CONFIG["price_terms"])
        # 同号再存不重复记跟进
        r, doc = self.post({"by": "小王", "purchase": payload(date="2026-11-17")})
        self.assertEqual(r.status, 200, doc)
        r, orders_doc = self.get_json("/api/orders")
        self.assertEqual(len(orders_doc["orders"][0]["history"]), 1)
        r, body = ts.ServerTest.req(self, "GET", "/api/purchase/xlsx?no=PO-90010", {"Host": "localhost"})
        self.assertEqual(r.status, 200)
        self.assertIn("filename*=UTF-8''", r.getheader("Content-Disposition"))
        self.assertIn(quote("采购订单-PO-90010-甲厂.xlsx"), r.getheader("Content-Disposition"))
        self.assertTrue(zipfile.is_zipfile(io.BytesIO(body)))
        r, _ = ts.ServerTest.req(self, "GET", "/api/purchase/xlsx?no=nope", {"Host": "localhost"})
        self.assertEqual(r.status, 404)
        # 打印页（/?print=）要的那张单：只给有编辑权限的人
        r, d = self.get_json("/api/purchase/doc?no=PO-90010")
        self.assertEqual((r.status, d["doc"]["no"], d["doc"]["show_taxed"]), (200, "PO-90010", True))
        self.assertEqual(self.get_json("/api/purchase/doc?no=nope")[0].status, 404)
        self.assertEqual(self.get_json("/api/purchase/doc?no=PO-90010", {**CF, "Host": HOST})[0].status, 401)

    def test_remember_off(self):
        # 命令行指定供方时不学简称：PO 上写甲厂、实际下给乙厂，不能把「甲厂」记成乙厂
        r, doc = self.post({"by": "hermes", "purchase": payload(seller={"name": "乙厂有限公司", "lines": []}, remember=False)})
        self.assertEqual(r.status, 200, doc)
        self.assertFalse((self.data / "purchase_vendors.json").exists())

    def test_options_remembered_per_vendor(self):
        key = quote("90010|凯阔")
        r, doc = self.post({"by": "小王", "purchase": payload(price_mode="incl", lines=[{"pn": "P-1", "qty": "2", "price": "226"}])})
        self.assertEqual(r.status, 200, doc)
        self.assertEqual((doc["purchase"]["price_mode"], doc["purchase"]["show_taxed"], doc["purchase"]["taxed"]), ("incl", False, 452))
        r, d = self.get_json(f"/api/purchase/draft?key={key}")
        self.assertEqual((d["doc"]["price_mode"], d["doc"]["show_taxed"]), ("incl", False))
        vend = json.loads((self.data / "purchase_vendors.json").read_text(encoding="utf-8"))["vendors"][0]
        self.assertEqual((vend["price_mode"], vend["show_taxed"]), ("incl", False))
        r, orders_doc = self.get_json("/api/orders")
        self.assertEqual((orders_doc["meta"]["purchase"]["price_mode"], orders_doc["meta"]["purchase"]["show_taxed"]), ("ex", True))
        r, body = ts.ServerTest.req(self, "GET", "/api/purchase/xlsx?no=PO-90010", {"Host": "localhost"})
        self.assertNotIn("含税总计", zipfile.ZipFile(io.BytesIO(body)).read("xl/worksheets/sheet1.xml").decode())
        # 存过的旧单（税率 0、没有选项字段）再打开：不出含税总计那一行
        saved = json.loads((self.data / "purchases.json").read_text(encoding="utf-8"))
        for k in ("price_mode", "show_taxed"):
            saved["purchases"]["PO-90010"].pop(k)
        saved["purchases"]["PO-90010"]["tax_rate"] = 0
        (self.data / "purchases.json").write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")
        r, d = self.get_json(f"/api/purchase/draft?key={key}")
        self.assertEqual((d["doc"]["price_mode"], d["doc"]["show_taxed"]), ("ex", False))

    def test_font_only_from_data_dir(self):
        r, _ = ts.ServerTest.req(self, "GET", "/fonts/Deng.ttf", {"Host": "localhost"})
        self.assertEqual(r.status, 404)
        (self.data / "fonts").mkdir()
        (self.data / "fonts" / "Deng.ttf").write_bytes(b"fake-font")
        r, body = ts.ServerTest.req(self, "GET", "/fonts/Deng.ttf", {"Host": "localhost"})
        self.assertEqual((r.status, body, r.getheader("Content-Type")), (200, b"fake-font", "font/ttf"))
        self.assertIn("max-age", r.getheader("Cache-Control"))
        r, _ = ts.ServerTest.req(self, "GET", "/fonts/../orders.json", {"Host": "localhost"})
        self.assertEqual(r.status, 404)
        r, _ = ts.ServerTest.req(self, "GET", "/fonts/Deng.ttf", CF)  # 经 Cloudflare 没登录的不给
        self.assertNotEqual(r.status, 200)

    def upload(self, kind, body, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("POST", f"/api/purchase/asset?kind={kind}", body=body, headers={"Host": "localhost", **(headers or {}), "Content-Type": "image/png"})
        r = c.getresponse()
        doc = json.loads(r.read() or b"{}")
        c.close()
        return r, doc

    def test_assets_and_seal(self):
        r, doc = self.get_json("/api/orders")
        self.assertEqual(doc["meta"]["purchase"]["assets"], {"logo": 0, "seal": 0})
        r, _ = ts.ServerTest.req(self, "GET", "/assets/seal", {"Host": "localhost"})
        self.assertEqual(r.status, 404)
        r, doc = self.upload("seal", b"GIF89a-not-allowed")
        self.assertEqual(r.status, 400, doc)
        r, doc = self.upload("stamp", png())
        self.assertEqual(r.status, 400, doc)
        r, doc = self.upload("seal", png())
        self.assertEqual(r.status, 200, doc)
        r, doc = self.upload("logo", JPEG)
        self.assertEqual(r.status, 200, doc)
        self.assertEqual(oct((self.data / "assets" / "seal.png").stat().st_mode & 0o777), "0o600")
        r, body = ts.ServerTest.req(self, "GET", "/assets/seal", {"Host": "localhost"})
        self.assertEqual((r.status, r.getheader("Content-Type"), body), (200, "image/png", png()))
        r, body = ts.ServerTest.req(self, "GET", "/assets/logo", {"Host": "localhost"})
        self.assertEqual(r.getheader("Content-Type"), "image/jpeg")
        r, doc = self.upload("logo", png(9, 3))  # 换成 PNG：旧的 JPG 删掉
        self.assertEqual(r.status, 200, doc)
        self.assertEqual(sorted(p.name for p in (self.data / "assets").iterdir()), ["logo.png", "seal.png"])
        r, doc = self.get_json("/api/orders")
        self.assertTrue(all(doc["meta"]["purchase"]["assets"].values()))
        # 导出的 Excel 带 logo 和公章；去掉公章再存，就只带 logo
        r, d = self.get_json(f"/api/purchase/draft?key={quote('90010|凯阔')}")
        self.assertTrue(d["doc"]["seal"])
        self.assertEqual(self.post({"by": "小王", "purchase": payload()})[0].status, 200)
        r, body = ts.ServerTest.req(self, "GET", "/api/purchase/xlsx?no=PO-90010", {"Host": "localhost"})
        self.assertEqual(len([n for n in zipfile.ZipFile(io.BytesIO(body)).namelist() if n.startswith("xl/media/")]), 2)
        self.assertEqual(self.post({"by": "小王", "purchase": payload(seal=False)})[0].status, 200)
        r, d = self.get_json(f"/api/purchase/draft?key={quote('90010|凯阔')}")
        self.assertFalse(d["doc"]["seal"])  # 再打开还是不盖
        r, body = ts.ServerTest.req(self, "GET", "/api/purchase/xlsx?no=PO-90010", {"Host": "localhost"})
        self.assertEqual(len([n for n in zipfile.ZipFile(io.BytesIO(body)).namelist() if n.startswith("xl/media/")]), 1)
        # 公章图片只给有编辑权限的人看，只读的人也不能换图
        r, _ = ts.ServerTest.req(self, "GET", "/assets/seal", CF)
        self.assertNotEqual(r.status, 200)
        r, _ = ts.ServerTest.req(self, "POST", "/login", CF, urlencode({"password": PW}))
        view = {**CF, "Cookie": ts.ServerTest.cookie_from(self, r)}
        r, _ = ts.ServerTest.req(self, "GET", "/assets/seal", view)
        self.assertEqual(r.status, 403)
        r, doc = self.upload("seal", png(2, 2), {**view, "Origin": f"https://{HOST}"})
        self.assertEqual(r.status, 403, doc)
        self.assertEqual((self.data / "assets" / "seal.png").read_bytes(), png())

    def test_viewers_cannot(self):
        r, _ = ts.ServerTest.req(self, "POST", "/login", CF, urlencode({"password": PW}))
        view = {**CF, "Cookie": ts.ServerTest.cookie_from(self, r)}
        r, doc = self.get_json("/api/orders", view)
        self.assertNotIn("purchase", doc["meta"])
        r, _ = self.get_json(f"/api/purchase/draft?key={quote('90010|凯阔')}", view)
        self.assertEqual(r.status, 403)
        r, _ = self.post({"by": "x", "purchase": payload()}, {**view, "Origin": f"https://{HOST}"})
        self.assertEqual(r.status, 403)
        self.assertFalse((self.data / "purchases.json").exists())


if __name__ == "__main__":
    unittest.main()
