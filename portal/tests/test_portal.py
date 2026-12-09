"""portal_server.py 的测试：python3 -m unittest discover -s tests（在 portal/ 里跑）。JWT 的造法和 PO 页的测试共用。"""
import http.client
import json
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "portal"))
sys.path.insert(0, str(ROOT / "po-tracker" / "tests"))
import portal_server  # noqa: E402
import cf_access  # noqa: E402
from test_cf_access import AUD, N1, certs, make_jwt  # noqa: E402

HOST = "portal.kavis-tech.com"
CF = {"Host": HOST, "Cf-Ray": "8abc-NRT", "Cf-Connecting-Ip": "203.0.113.9", "X-Forwarded-Proto": "https"}


class PortalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.users = self.tmp / "users.json"
        self.users.write_text(json.dumps({"users": [
            {"email": "zill@kvstek.com", "name": "Zane", "quote": "admin", "po": "editor", "tools": True},
            {"email": "gene@kvstek.com", "name": "Gene", "quote": "viewer", "po": "viewer", "tools": True},
            {"email": "po-only@kvstek.com", "name": "只看 PO", "po": "viewer"},
            {"email": "none@kvstek.com", "name": "没开"},
            {"email": "gone@kvstek.com", "quote": "admin", "disabled": True},
        ]}), encoding="utf-8")
        self.cfg = self.tmp / "config.json"
        self.cfg.write_text(json.dumps({"password": "x", "access": {"team": "kvs-test", "aud": [AUD]},
                                        "usersFile": str(self.users)}), encoding="utf-8")
        self.app = portal_server.App(self.cfg, [HOST])
        self.app.verifier = cf_access.AccessVerifier(lambda u: certs(("k1", N1)))
        self.srv = portal_server.make_server(self.app, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp)

    def get(self, headers, path="/"):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("GET", path, headers=headers)
        r = c.getresponse()
        body = r.read().decode("utf-8")
        c.close()
        return r, body

    def as_(self, email, **claims):
        return {**CF, "Cf-Access-Jwt-Assertion": make_jwt(email=email, **claims)}

    def test_admin_sees_all_three_editable(self):
        r, body = self.get(self.as_("zill@kvstek.com"))
        self.assertEqual(r.status, 200)
        self.assertIn("你好，Zane", body)
        for url in ("https://quote.kavis-tech.com", "https://po.kavis-tech.com", "https://tools.kavis-tech.com"):
            self.assertIn(f'href="{url}"', body)
        self.assertEqual(body.count(">可改<"), 2)
        self.assertIn(">能用<", body)
        self.assertIn("/cdn-cgi/access/logout", body)
        self.assertEqual(r.getheader("Cache-Control"), "private, no-store")

    def test_viewer_and_partial(self):
        r, body = self.get(self.as_("gene@kvstek.com"))
        self.assertEqual(body.count(">只看<"), 2)
        self.assertIn("tools.kavis-tech.com", body)
        r, body = self.get(self.as_("po-only@kvstek.com"))
        self.assertIn("po.kavis-tech.com", body)
        self.assertNotIn("quote.kavis-tech.com", body)
        self.assertNotIn("tools.kavis-tech.com", body)
        r, body = self.get(self.as_("none@kvstek.com"))
        self.assertEqual(r.status, 200)
        self.assertIn("还没有给你开任何网页", body)

    def test_not_listed_disabled_and_bad_tokens(self):
        for email in ("stranger@example.com", "gone@kvstek.com"):
            r, body = self.get(self.as_(email))
            if email == "gone@kvstek.com":  # 停用：名单上有这一行但什么都没开
                self.assertIn("还没有给你开任何网页", body)
            else:
                self.assertEqual(r.status, 403)
                self.assertIn("还没有开通", body)
        r, body = self.get(self.as_("<b>x</b>@example.com"))
        self.assertNotIn("<b>x</b>@", body)
        r, _ = self.get(self.as_("zill@kvstek.com", exp=int(time.time()) - 600))
        self.assertEqual(r.status, 401)
        r, _ = self.get({**CF, "Cf-Access-Jwt-Assertion": "junk"})
        self.assertEqual(r.status, 401)
        r, _ = self.get(CF)
        self.assertEqual(r.status, 401)

    def test_hosts_https_and_local(self):
        r, _ = self.get({**self.as_("zill@kvstek.com"), "Host": "evil.example.com"})
        self.assertEqual(r.status, 421)
        r, _ = self.get({**self.as_("zill@kvstek.com"), "X-Forwarded-Proto": "http"})
        self.assertEqual((r.status, r.getheader("Location")), (308, f"https://{HOST}/"))
        r, body = self.get({"Host": "localhost"})
        self.assertEqual(r.status, 200)
        self.assertEqual(body.count('class="card"'), 3)
        r, _ = self.get({"Host": "localhost", "Cf-Ray": "x"})  # 带 cf 头的不当本机
        self.assertEqual(r.status, 421)
        r, _ = self.get(self.as_("zill@kvstek.com"), "/other")
        self.assertEqual(r.status, 404)
        r, body = self.get({"Host": "anything"}, "/healthz")
        self.assertEqual((r.status, body), (200, "ok"))

    def test_no_access_config(self):
        self.cfg.write_text(json.dumps({"password": "x"}), encoding="utf-8")
        r, _ = self.get(self.as_("zill@kvstek.com"))
        self.assertEqual(r.status, 401)


if __name__ == "__main__":
    unittest.main()
