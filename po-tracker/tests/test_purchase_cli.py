"""purchase_cli.py：交期换算、零件和单价的规则、连着真服务走一遍（不开 Chrome）。数据全是编的。"""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]

import po_server  # noqa: E402
import purchase_cli as cli  # noqa: E402

ORDERS = [
    {"po": "90010", "supplier": "乙厂", "due_date": "2027-01-08", "customer_po": "22500001",
     "lines": [{"pn": "P-1", "rev": "A", "desc": "PART ONE", "qty": 2, "unit_price": 226, "customer_line": "10"},
               {"pn": "P-2", "rev": "B", "desc": "PART TWO", "qty": 1, "unit_price": 113, "customer_line": "20"},
               {"pn": "P-2", "rev": "B", "desc": "PART TWO", "qty": 3, "unit_price": 113, "customer_line": "30"}]},
    {"po": "90011", "supplier": "丙厂", "lines": [{"pn": "P-9", "qty": 1, "unit_price": 10}]},
]
VENDORS = [{"name": "某某含税精密有限公司", "names": ["ZTL"], "lines": ["地址：甲路 1 号"], "price_mode": "incl", "show_taxed": False},
           {"name": "某某未税五金有限公司", "names": ["兴华", "XH"], "lines": ["地址：乙路 2 号"], "price_mode": "ex", "show_taxed": False}]


class LeadTest(unittest.TestCase):
    def test_add_lead(self):
        for start, lead, want in (("2026-12-23", "19天", "2027-01-11"), ("2026-12-23", "15个工作日", "2027-01-14"),
                                  ("2026-12-21", "12 工作日", "2027-01-07"), ("2027-02-04", "1工作日", "2027-02-15")):
            self.assertEqual(cli.add_lead(start, lead), want, lead)
        for bad in ("19", "两周", "19-20天"):
            with self.assertRaises(cli.CliError):
                cli.add_lead("2026-12-23", bad)


class MakeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.data, self.out = self.tmp / "data", self.tmp / "out"
        self.data.mkdir()
        (self.data / "orders.json").write_text(json.dumps({"orders": ORDERS}, ensure_ascii=False), encoding="utf-8")
        (self.data / "purchase_vendors.json").write_text(json.dumps({"vendors": VENDORS}, ensure_ascii=False), encoding="utf-8")
        self.srv = po_server.make_server(po_server.App(self.data, self.tmp / "none.json", []), 0)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(cli, "print_pdf", lambda base, no, pdf: pdf.write_bytes(b"%PDF-")), \
                mock.patch.object(cli, "check_pdf", lambda *a: (1, [])), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(["--base", f"http://127.0.0.1:{self.srv.server_address[1]}", "--data", str(self.data), *argv])
        return rc, out.getvalue() + err.getvalue()

    def make(self, *argv):
        return self.run_cli("make", *argv, "--out", str(self.out))

    def saved(self):
        try:
            return json.loads((self.data / "purchases.json").read_text(encoding="utf-8"))["purchases"]
        except FileNotFoundError:
            return {}

    def test_incl_vendor(self):
        rc, text = self.make("90010", "--vendor", "ZTL", "--price", "P-1=200", "--price", "P-2=1,100", "--merge",
                             "--date", "2026-12-23", "--lead", "19天")
        self.assertEqual(rc, 0, text)
        d = self.saved()["PO-90010"]
        self.assertEqual((d["date"], d["due"], d["price_mode"], d["show_taxed"], d["total"], d["saved_by"]),
                         ("2026-12-23", "2027-01-11", "incl", False, 4800, "hermes"))
        self.assertEqual([(x["pn"], x["line"], x["qty"], x["price"]) for x in d["lines"]], [("P-1", "10", 2, 200), ("P-2", "20/30", 4, 1100)])
        self.assertEqual((len(d["terms"]), d["terms"][4]), (5, "价格说明：以上单价均为含税价（含13%增值税）。"))
        self.assertIn("PO-90010", d["terms"][1])
        self.assertEqual(sorted(p.name for p in self.out.glob("*.*") if p.is_file()), ["采购订单-PO-90010-ZTL.pdf", "采购订单-PO-90010-ZTL.xlsx"])
        # 供方资料不变：PO 上写的是乙厂，不能记成 ZTL 的简称
        self.assertEqual(json.loads((self.data / "purchase_vendors.json").read_text(encoding="utf-8"))["vendors"], VENDORS)
        # 已经做过：不加 --redo 不动；加了就备份、只改给了的
        rc, text = self.make("90010", "--vendor", "ZTL", "--price", "P-1=1")
        self.assertEqual((rc, "--redo" in text), (1, True), text)
        rc, text = self.make("90010", "--vendor", "ZTL", "--redo", "--price", "P-1=180", "--extra-term", "备注：一")
        self.assertEqual(rc, 0, text)
        d2 = self.saved()["PO-90010"]
        self.assertEqual((d2["date"], d2["due"], [x["price"] for x in d2["lines"]], d2["terms"][5:]), (d["date"], d["due"], [180, 1100], ["备注：一"]))
        self.assertEqual(len(list(self.data.glob("purchases.json.bak-*-before-PO-90010"))), 1)
        rc, text = self.make("90010", "--vendor", "ZTL", "--redo", "--date", "2026-12-24")
        self.assertIn("交付日期没给", text)
        self.assertIn("备注：一", text)  # 没带过来的条款要说
        self.assertEqual(len(self.saved()["PO-90010"]["terms"]), 5)

    def test_ex_vendor_and_split(self):
        rc, text = self.make("90010A", "--vendor", "XH", "--only", "P-1", "--price", "P-1=150", "--due", "2027-01-08")
        self.assertEqual(rc, 0, text)
        d = self.saved()["PO-90010A"]
        self.assertEqual((d["key"], d["price_mode"], d["show_taxed"], d["total"], d["terms"][4]),
                         ("90010|乙厂", "ex", False, 300, "价格说明：以上单价均为未税价。"))
        self.assertIn("PO-90010A", d["terms"][1])
        self.assertIn("P-2 不在这张单里", text)
        # 没报价：不给价就不做；明说照 Tony 的价才 ÷1.13
        rc, text = self.make("90010B", "--vendor", "XH", "--skip", "P-1")
        self.assertEqual((rc, "没给单价：P-2" in text), (1, True), text)
        rc, text = self.make("90010B", "--vendor", "XH", "--skip", "P-1", "--po-price", "--merge")
        self.assertEqual((rc, self.saved()["PO-90010B"]["total"]), (0, 400), text)
        self.assertIn("不是供方报价", text)

    def test_lines_file(self):
        f = self.tmp / "l.json"
        f.write_text(json.dumps([{"pn": "KIT-1", "rev": "AA", "desc": "KIT", "qty": 20, "price": 2215}, {"pn": "P-1", "price": 5}]), encoding="utf-8")
        rc, text = self.make("90010", "--vendor", "ZTL", "--lines", str(f))
        self.assertEqual(rc, 0, text)
        self.assertEqual([(x["pn"], x["line"], x["desc"], x["qty"], x["amount"]) for x in self.saved()["PO-90010"]["lines"]],
                         [("KIT-1", "", "KIT", 20, 44300), ("P-1", "10", "PART ONE", 2, 10)])

    def test_trial_and_errors(self):
        rc, text = self.make("90010", "--vendor", "ZTL", "--po-price", "--trial")
        self.assertEqual((rc, "试跑" in text), (0, True), text)
        self.assertEqual(self.saved(), {})
        for argv, msg in ((("90010", "--vendor", "丁厂"), "没存过供方"), (("99999", "--vendor", "ZTL"), "没有 PO"),
                          (("90010", "--vendor", "ZTL", "--price", "P-1"), "看不懂"), (("90010", "--vendor", "ZTL", "--price", "P-7=1"), "没有 P-7"),
                          (("90010", "--vendor", "ZTL", "--po-price", "--lead", "19"), "天还是工作日"),
                          (("90010", "--vendor", "ZTL", "--redo"), "没有做过")):
            rc, text = self.make(*argv)
            self.assertEqual((rc, msg in text), (1, True), text)
        self.assertEqual(self.saved(), {})

    def test_show(self):
        self.make("90010", "--vendor", "ZTL", "--po-price")
        rc, text = self.run_cli("show", "PO-90010")
        self.assertEqual(rc, 0)
        for x in ("90010|乙厂", "Tony 含税价 226", "已做过 PO-90010"):
            self.assertIn(x, text)


if __name__ == "__main__":
    unittest.main()
