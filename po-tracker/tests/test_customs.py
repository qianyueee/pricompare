"""做报关单据（customs.py、customs_form.py、po_server 的接口）的测试。数据都是假的。"""
import io
import json
import re
import shutil
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from urllib.parse import quote, urlencode
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import customs  # noqa: E402
import customs_form  # noqa: E402
import po_server  # noqa: E402
from edits import EditError  # noqa: E402
import test_purchase as tp  # noqa: E402
import test_server as ts  # noqa: E402

CF, HOST, PW, png = ts.CF, ts.HOST, ts.PW, tp.png
CONFIG = {
    "exporters": [
        {"key": "aa", "short": "甲", "code": "91440300TESTTEST00/4403000TST", "name": "深圳市测试甲有限公司", "address": "某路 1 号", "source": "深圳特区", "clerk": "张三",
         "contact": {"name": "张三", "phone": "000", "email": "a@example.com"}, "seal": "seal"},
        {"key": "bb", "short": "乙", "code": "91440300TESTTEST01/4403000TSU", "name": "深圳市测试乙有限公司", "address": "某路 2 号", "seal": "seal-bb"}],
    "buyer": {"name": "TEST BUYER LLC", "aeo": "非AEO互认", "address": ["1 Example Rd", "Nowhere, CA"]},
    "trade_country": "美国",
    "next_step": {"XUS": "美国", "XSG": "新加坡"},
}
ORDERS = [
    {"po": "90010", "supplier": "甲厂", "order_date": "2026-11-20", "customer_po": "C-10001", "lines": [
        {"pn": "9000001-000", "rev": "A", "desc": "BRACKET", "qty": 8, "next_step": "XSG", "unit_price": 777},
        {"pn": "9000002-000", "desc": "PLATE", "qty": 2, "next_step": "XSG"},
        {"pn": "9000003-000", "desc": "SPACER", "qty": 5, "next_step": "XSG"}]},
    {"po": "90011", "supplier": "乙厂", "order_date": "2026-11-21", "customer_po": "C-10002", "lines": [
        {"pn": "9000004-000", "qty": 3, "next_step": "XUS"}, {"pn": "9000005-000", "qty": 1, "next_step": "XUS"}]},
]


def master_row(pn, material="", process="", size=""):
    cells = [""] * 34
    cells[3], cells[23], cells[26], cells[27] = pn, material, process, size
    return {"cells": cells}


MASTER = {"master": {"rows": [
    master_row("9000001-000", "AL 6061-T6", "CNC", "10*20*30"), master_row("9000002-000", "铝合金 5052"), master_row("9000003-000", "PEEK", "CNC"),
    master_row("9000004-000", "SUS304", "钣金+焊接"), master_row("9000005-000", "SPCC", "钣金")]}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.data = self.tmp / "data"
        self.data.mkdir()
        (self.data / "customs.json").write_text(json.dumps(CONFIG), encoding="utf-8")
        (self.data / "orders.json").write_text(json.dumps({"version": 1, "orders": ORDERS}), encoding="utf-8")
        (self.tmp / "master.json").write_text(json.dumps(MASTER), encoding="utf-8")
        (self.tmp / "config.json").write_text(json.dumps({"password": ts.po_server.hash_password(PW)}), encoding="utf-8")
        self.cfg = customs.load_config(self.data)
        self.master = customs.Master().lookup(self.tmp / "master.json")
        self.by_key = {customs.order_key(o): o for o in ORDERS}

    def draft(self, orders=ORDERS[:1], history=None):
        return customs.draft(orders, self.cfg, self.master, history or {}, "2026-12-26")

    def filled(self, **over):
        """一票填齐了的：铝 10 件、塑胶 5 件。"""
        d = self.draft()
        d.update(contract_date="2026-11-01", invoice_no="112233", pack="纸箱", cartons="2", gross="7.4", awb="1234567890")
        d["lines"][0].update(name="铝合金支架", price="12.5", net="6.5")
        d["lines"][1].update(name="塑胶垫片", amount="33.33", net="0.2")
        d.update(over)
        return d

    def build(self, d):
        return customs.build(d, self.by_key, self.cfg)


class MasterTest(Base):
    def test_classify(self):
        cases = {"AL_6061-T6": "al", "5052-H32 铝板 2.0mm": "al", "MIC-6": "al", "304": "ss", "CRES 303（303不锈钢）": "ss", "17-7PH STAINLESS STEEL.": "ss", "加硬301": "ss",
                 "黑色POM": "pl", "白色PA6": "pl", "PET-P": "pl", "透明PC": "pl", "黄铜 C360": "br", "氧化锆陶瓷": "zr",
                 # 认不出、两种材质、没有现成写法的都空着
                 "": "", "/": "", "SPCC": "", "1018 冷轧钢板 1.5mm": "", "PEEK+304": "", "氧化铝陶瓷": "", "FR4": "", "C64200 铝硅青铜": "", "GR5钛合金": "", "Invar36": ""}
        for text, want in cases.items():
            self.assertEqual(customs.classify(text), want, text)

    def test_process(self):
        for text, want in {"CNC": "CNC", "车床": "CNC", "钣金+焊接": "钣金", "Sheet Metal": "钣金", "激光切割+折弯+压铆": "钣金", "CNC/钣金": "", "": "", "外购件": ""}.items():
            self.assertEqual(customs.process_of(text), want, text)

    def test_conflicting_rows(self):
        p = self.tmp / "m2.json"
        p.write_text(json.dumps({"master": {"rows": [master_row("9-1", "SUS304"), master_row("9-1", "AL 6061"), master_row("9-2", "6061", "CNC"), master_row("9-2", "AL 6061-T6")]}}), encoding="utf-8")
        got = customs.Master().lookup(p)
        self.assertEqual((got["9-1"]["cls"], got["9-1"]["mixed"]), ("", True))  # 两次写的材质不一样：不带
        self.assertEqual((got["9-2"]["cls"], got["9-2"]["process"]), ("al", "CNC"))
        self.assertEqual(customs.Master().lookup(self.tmp / "没有.json"), {})


class DraftTest(Base):
    def test_groups_by_material(self):
        d = self.draft()
        self.assertEqual([(x["cls"], x["hs"], x["qty"], len(x["parts"])) for x in d["lines"]], [("al", "7616999000", 10, 2), ("pl", "3926901000", 5, 1)])
        self.assertEqual((d["dest"], d["contract_no"], d["contract_date"], d["invoice_no"], d["ship_by"]), ("新加坡", "C-10001", "", "", "2027-01-26"))
        self.assertEqual(d["remark"], "出口货物在最终目的国（地区）享受优惠关税/退税")
        self.assertFalse(d["confirm"])
        self.assertEqual(d["exporter"], "aa")

    def test_never_guesses(self):
        """名称、单价、净重、件数、毛重查不到就空着；PO 上的价哪里都不出现。"""
        d = self.draft()
        for x in d["lines"]:
            self.assertEqual((x["name"], x["price"], x["amount"], x["net"]), ("", "", "", ""))
        self.assertEqual((d["cartons"], d["gross"], d["pack"]), ("", "", ""))
        self.assertNotIn("777", json.dumps(d))
        spcc = self.draft(ORDERS[1:])["lines"][1]
        self.assertEqual((spcc["cls"], spcc["hs"], spcc["elements"]), ("", "", ""))

    def test_us_uses_own_po(self):
        d = self.draft(ORDERS[1:])
        self.assertEqual((d["dest"], d["contract_no"], d["contract_date"], d["invoice_no"], d["confirm"]), ("美国", "90011", "2026-11-21", "90011", True))

    def test_mixed_destinations_left_blank(self):
        d = self.draft(ORDERS)
        self.assertEqual((d["dest"], d["contract_no"], d["remark"]), ("", "", ""))
        self.assertEqual(d["choices"]["contracts"], ["90010+90011", "C-10001", "C-10002"])

    def test_history_fills_name_only(self):
        h = {"9000003-000": {"name": "塑胶垫片", "price": 3.2, "net_each": 0.04, "date": "2026-10-01"}}
        x = self.draft(history=h)["lines"][1]
        self.assertEqual((x["name"], x["price"], x["net"], x["parts"][0]["hist"]["price"]), ("塑胶垫片", "", "", 3.2))
        self.assertEqual(self.draft(history={"9000001-000": {"name": "铝合金支架"}})["lines"][0]["name"], "")  # 另一个 P/N 没申报过，不一起带


class BuildTest(Base):
    def test_amounts(self):
        doc = self.build(self.filled())
        a, b = doc["lines"]
        self.assertEqual((a["qty"], a["price"], a["amount"]), (10, 12.5, 125))
        self.assertEqual((b["price"], b["amount"]), (6.666, 33.33))  # 只填总价：倒算单价，4 位小数
        self.assertEqual((doc["total"], doc["total_upper"], doc["net"], doc["gross"]), (158.33, "壹佰伍拾捌元叁角叁分", 6.7, 7.4))
        self.assertAlmostEqual(a["gross"] + b["gross"], 7.4)
        self.assertEqual(customs.problems(doc, self.cfg), [])
        self.assertEqual(a["elements"], "0|0|非工业用，用于半导体设备|铝合金制|支架|加工方式：CNC|型号：9000001-000、9000002-000")
        self.assertEqual(customs.file_name(doc), "1234567890报关单据")

    def test_typed_total_kept_only_within_rounding(self):
        d = self.filled()
        d["lines"][0]["parts"][0]["qty"] = "78"
        d["lines"][0].update(price="34.1251", amount="2730.01")  # 80 × 34.1251 = 2730.008
        self.assertEqual(self.build(d)["lines"][0]["amount"], 2730.01)
        d["lines"][0].update(price="34", amount="2730.01")  # 对不上的按数量 × 单价
        self.assertEqual(self.build(d)["lines"][0]["amount"], 2720)

    def test_draft_can_be_incomplete(self):
        doc = self.build(self.draft())
        lack = customs.problems(doc, self.cfg)
        self.assertIsNone(doc["total"])
        for what in ("合同日期没填", "发票编号没填", "件数没填", "毛重没填", "第 1 项商品名称没填", "第 2 项单价没填", "第 1 项净重没填"):
            self.assertIn(what, lack)

    def test_problems(self):
        d = self.filled(gross="5")
        self.assertIn("毛重 5 比净重 6.7 还小", customs.problems(self.build(d), self.cfg))
        d["lines"][0]["name"] = "铝合金"
        self.assertIn("第 1 项名称只有材质，没写是什么部件", customs.problems(self.build(d), self.cfg))

    def test_bad_input(self):
        def bad(**over):
            with self.assertRaises(EditError):
                self.build(self.filled(**over))

        bad(exporter="zz")
        bad(orders=["99999|没有"])
        bad(orders=[])
        bad(lines=[])
        bad(cartons="1.5")
        bad(gross="-1")
        bad(declare_date="2026-13-01")
        bad(id="../x")
        for k, v in (("hs", "123"), ("cls", "xx"), ("price", "abc"), ("net", "NaN")):
            d = self.filled()
            d["lines"][0][k] = v
            bad(lines=d["lines"])
        d = self.filled()
        d["lines"][0]["parts"][0]["key"] = "90011|乙厂"  # 零件要在选的 PO 里
        bad(lines=d["lines"])

    def test_manual_elements_kept(self):
        d = self.filled()
        d["lines"][0].update(elements="0|0|手改的", elements_auto=False)
        d["lines"][1].update(size="1*2*3mm", strength="30mpa")
        a, b = self.build(d)["lines"]
        self.assertEqual(a["elements"], "0|0|手改的")
        self.assertTrue(b["elements"].endswith("|型号：9000003-000|规格：1*2*3mm|抗拉强度：30mpa"))

    def test_split_gross(self):
        self.assertEqual(customs.split_gross(12.2, [5.2, 5]), [6.22, 5.98])
        self.assertEqual(customs.split_gross(0.2, [0.05, 0.05]), [0.1, 0.1])
        self.assertAlmostEqual(sum(customs.split_gross(10, [1, 1, 1])), 10)

    def test_small_tools(self):
        self.assertEqual(customs.add_months("2026-12-31", 2), "2027-02-28")
        self.assertEqual(customs.usd_upper(2730.01), "贰仟柒佰叁拾元零壹分")
        many = [{"pn": f"900000{i}-000"} for i in range(8)]
        self.assertTrue(customs.pns_text(many).endswith("9000005-000 等8款"))


class FormTest(Base):
    NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}

    def cells(self, z, i):
        out = {}
        for c in ET.fromstring(z.read(f"xl/worksheets/sheet{i}.xml")).iterfind(".//m:c", self.NS):
            f, v = c.find("m:f", self.NS), c.find("m:v", self.NS)
            t = "".join(x.text or "" for x in c.iterfind(".//m:t", self.NS))
            out[c.get("r")] = (f.text if f is not None else None, v.text if v is not None else t)
        return out

    def test_xlsx(self):
        doc = self.build(self.filled())
        z = zipfile.ZipFile(io.BytesIO(customs_form.render_xlsx(doc, self.cfg, {"seal": png(), "sign": png(6, 2)})))
        for n in z.namelist():
            if n.endswith((".xml", ".rels")):
                ET.fromstring(z.read(n))
        self.assertEqual(re.findall(r'<sheet name="([^"]+)"', z.read("xl/workbook.xml").decode()), ["报关单", "发票", "装箱单", "合同"])
        self.assertEqual(len([n for n in z.namelist() if n.startswith("xl/media/")]), 2)  # 四张表共用一张公章图
        dec, inv, pack, con = (self.cells(z, i) for i in range(1, 5))
        self.assertEqual((dec["C3"][1], dec["K4"][1] or dec["J4"][1], dec["C8"][1]), ("91440300TESTTEST00/4403000TST\n深圳市测试甲有限公司", "1234567890", "C-10001"))
        self.assertEqual((dec["C13"][1], dec["B13"][1], dec["I13"]), ("铝合金支架", "7616999000", ("ROUND(H13*E13,2)", "125")))
        self.assertEqual(inv["H5"], ("报关单!I13", "125"))
        self.assertEqual(inv["H15"], ("SUM(H5:H14)", "158.33"))
        self.assertEqual(pack["G9"], ("报关单!E14", "6.5"))
        self.assertEqual(con["G27"], ("SUM(G19:G26)", "158.33"))
        # 跨表引用的每一格都真的有东西，值一样
        sheets = {"报关单": dec, "发票": inv, "装箱单": pack, "合同": con}
        for name, sheet in sheets.items():
            for ref, (f, v) in sheet.items():
                m = re.fullmatch(r"(报关单|发票|装箱单)!([A-Z]+\d+)", f or "")
                if m:
                    self.assertEqual(sheets[m[1]][m[2]][1], v, f"{name}!{ref} = {f}")

    def test_inexact_total_is_a_value(self):
        d = self.filled()
        d["lines"][0]["parts"][0]["qty"] = "598"
        d["lines"][0].update(price="", amount="1000.01")  # 600 件，4 位小数的单价乘不回来
        doc = self.build(d)
        self.assertEqual(doc["lines"][0]["amount"], 1000.01)
        z = zipfile.ZipFile(io.BytesIO(customs_form.render_xlsx(doc, self.cfg)))
        self.assertEqual(self.cells(z, 1)["I13"], (None, "1000.01"))

    def test_html(self):
        doc = self.build(self.filled(awb="<b>1"))
        page = customs_form.render_html(doc, self.cfg, {"seal": png()}, {"seal": "/assets/seal?v=1"})
        self.assertEqual((page.count('class="cus-page"'), page.count("<img ")), (4, 4))
        self.assertIn("&lt;b&gt;1", page)
        for text in ("壹佰伍拾捌元叁角叁分", "2026/12/26", "6.666", "合计总价美元", "THE SELLERS"):
            self.assertIn(text, page)
        self.assertEqual(customs_form.render_html({**doc, "seal": False}, self.cfg, {"seal": png()}).count("<img "), 0)

    def test_many_lines(self):
        d = self.filled()
        base = d["lines"][1]
        d["lines"] = [{**base, "parts": [dict(base["parts"][0])]} for _ in range(14)]
        doc = self.build(d)
        page = customs_form.render_html(doc, self.cfg)
        self.assertEqual(page.count("塑胶垫片"), 14 * 4)
        z = zipfile.ZipFile(io.BytesIO(customs_form.render_xlsx(doc, self.cfg)))
        self.assertEqual(self.cells(z, 2)["H19"][0], "SUM(H5:H18)")


class CustomsApiTest(Base):
    def setUp(self):
        super().setUp()
        self.app = po_server.App(self.data, self.tmp / "config.json", [HOST])
        self.srv = po_server.make_server(self.app, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)

    req = ts.ServerTest.req

    def get(self, path, headers=None):
        r, body = self.req("GET", path, headers)
        return r.status, r, body

    def post(self, path, obj, headers=None):
        import http.client
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("POST", path, body=json.dumps(obj).encode(), headers={"Host": "localhost", **(headers or {}), "Content-Type": "application/json"})
        r = c.getresponse()
        out = json.loads(r.read())
        c.close()
        return r.status, out

    def test_flow(self):
        key = "90010|甲厂"
        st, _, body = self.get(f"/api/customs/draft?key={quote(key)}")
        self.assertEqual((st, json.loads(body)["doc"]["orders"][0]["po"]), (200, "90010"))
        # 没填完：能存草稿，不能导出
        st, out = self.post("/api/customs/save", {"by": "李四", "customs": self.draft()})
        did = out["customs"]["id"]
        self.assertEqual((st, bool(out["customs"]["lack"])), (200, True))
        self.assertRegex(did, r"^BG\d{8}-01$")
        for p in ("xlsx", "print"):
            self.assertEqual(self.get(f"/api/customs/{p}?id={did}")[0], 409)
        # 填齐了：同一票接着存，能导出、打印
        st, out = self.post("/api/customs/save", {"by": "李四", "customs": self.filled(id=did)})
        self.assertEqual((st, out["customs"]["id"], out["customs"]["lack"]), (200, did, []))
        st, r, body = self.get(f"/api/customs/xlsx?id={did}")
        self.assertEqual((st, body[:2]), (200, b"PK"))
        self.assertIn(quote("1234567890报关单据.xlsx"), r.getheader("Content-Disposition"))
        st, _, body = self.get(f"/api/customs/print?id={did}")
        self.assertEqual((st, json.loads(body)["name"]), (200, "1234567890报关单据"))
        # 列表、PO 上的标记、跟进记录
        doc = json.loads(self.get("/api/orders")[2])
        o = next(x for x in doc["orders"] if x["key"] == key)
        self.assertEqual((o["customs"][0]["id"], o["customs"][0]["complete"]), (did, True))
        self.assertEqual([h["action"] for h in o["history"]], ["customs"])
        self.assertEqual([x["id"] for x in doc["meta"]["customs"]["list"]], [did])
        self.assertNotIn("address", doc["meta"]["customs"]["exporters"][0])
        # 存过的那票里单独一种零件的项，下次作为「上次申报」提示；几种并一项的只记名称
        d2 = json.loads(self.get(f"/api/customs/draft?key={quote(key)}")[2])["doc"]
        self.assertEqual((d2["lines"][1]["name"], d2["lines"][1]["parts"][0]["hist"]["price"], d2["lines"][1]["price"]), ("塑胶垫片", 6.666, ""))
        self.assertEqual(d2["lines"][0]["name"], "铝合金支架")
        self.assertNotIn("price", d2["lines"][0]["parts"][0]["hist"])
        # 重新打开、删掉
        self.assertEqual(json.loads(self.get(f"/api/customs/doc?id={did}")[2])["doc"]["choices"]["contracts"], ["90010", "C-10001"])
        self.assertEqual(self.post("/api/customs/delete", {"by": "李四", "id": did})[0], 200)
        self.assertEqual(self.get(f"/api/customs/doc?id={did}")[0], 404)
        self.assertEqual(self.post("/api/customs/save", {"by": "李四", "customs": self.filled(id=did)})[0], 404)
        self.assertEqual((self.data / "customs_docs.json").stat().st_mode & 0o777, 0o600)

    def test_exporter_seal(self):
        """乙公司的单据只盖乙的章；没有乙的章就不盖，不会拿甲的顶上。"""
        (self.data / "assets").mkdir()
        (self.data / "assets" / "seal.png").write_bytes(png())
        st, out = self.post("/api/customs/save", {"by": "李四", "customs": self.filled(exporter="bb")})
        did = out["customs"]["id"]
        self.assertNotIn("<img", json.loads(self.get(f"/api/customs/print?id={did}")[2])["html"])
        self.app.save_asset("seal-bb", png(6, 6))
        page = json.loads(self.get(f"/api/customs/print?id={did}")[2])["html"]
        self.assertEqual((page.count("/assets/seal-bb?v="), page.count("/assets/seal?")), (4, 0))
        self.assertEqual(self.get("/assets/seal-bb")[0], 200)
        self.assertEqual(self.get("/assets/seal-zz")[0], 404)
        with self.assertRaises(EditError):
            self.app.save_asset("seal-zz", png())

    def test_viewers_cannot(self):
        r, _ = self.req("POST", "/login", CF, urlencode({"password": PW}))
        viewer = {**CF, "Cookie": r.getheader("Set-Cookie").split(";", 1)[0]}
        for p in ("draft?key=90010", "doc?id=x", "print?id=x", "xlsx?id=x"):
            self.assertEqual(self.get(f"/api/customs/{p}", viewer)[0], 403)
        self.assertEqual(self.get("/assets/buyer-sign", viewer)[0], 403)
        self.assertEqual(self.post("/api/customs/save", {"by": "x", "customs": {}}, viewer)[0], 403)
        self.assertEqual(self.post("/api/customs/delete", {"by": "x", "id": "x"}, viewer)[0], 403)
        doc = json.loads(self.get("/api/orders", viewer)[2])
        self.assertNotIn("customs", doc["meta"])


if __name__ == "__main__":
    unittest.main()
