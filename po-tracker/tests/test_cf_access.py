"""cf_access.py 的测试：Cloudflare Access JWT 验签、人员名单；以及 po_server 接上邮箱登录后的权限。

python3 -m unittest discover -s tests（在 po-tracker/ 里跑）。
测试用的 RSA 钥匙是专门为测试生成的（只在这里用），签名用纯 Python 的 pow 做。
"""
import base64
import hashlib
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cf_access  # noqa: E402
import po_server  # noqa: E402

E = 65537
N1 = int(
    "954fc099dcad523ab93162c9a513e285ef70ba2a5aa09ecc2d2976fe3b8ee425cb6352713f5d28f9e33b49254527f18b"
    "ec5fb0b575b9717f3d2e081b6bb4dd316bba6103510799b89a96b2354e2ccf2431fd71a95c3e2f8ed7400da86d1fe7f2"
    "84b3d7c4b0260f785f65e59e9a5040dbeddc183d8bd9d17faa85d1394d13833439bed292d62e5c80fb1870641ea3f5ef"
    "76adcb5b5af326875f1d55b9b4635a5e23c28ccdffbf2b95fab59ca04245810efd1442a9e4147fa95c85976127416ae4"
    "d82a6199a276613c37007dcdd25adc632333098ca8494c6f3bd061a54ed574bad5b56a5ee12c07c946d3d4bc665cf9a3"
    "5b157317b9e7e56d5c6be65806c7b13d",
    16,
)
D1 = int(
    "385d56f3be5e9f801391151dd1f763b7f3dfb6276ef6db7b70410aee864536d31da86ce2db6cab9f49ac83bc5212f618"
    "402f0f623102c459a81acc6cad88254816c6d10093822f01853a06242152c10f84df8c1cc6f9a2b2658784a064317b3a"
    "0de6663995d588598489ced8c4a02f1bd6fb131b88c3bd56586513ca71d23fe0cf95de7a4db5acc1d9d9c14b2d78b5d2"
    "04ae54d42b1d1316dd81c012f2bbd7b6446bcadeec2e953a07ac9c52e58cdefa44e219f68221cec36bf0a40f3b600d34"
    "9a410dd7fe0b4555d235f23b15fda05156ba5f65d3c53b1779f390c58c80b8c8aa6655ebfdca03357c980c52c82ff61f"
    "6bbb0d09cde68e841e1ebfd2861e2171",
    16,
)
N2 = int(
    "c15edd72e1bee992b1167d6881d49cd427ea5aa7383c5ae4b6a5da8e408c0808b0daee4a3c1741c6a0d42cf69bed5211"
    "811179b32ee26715db7d3ec0ae0f17eda4194ed49570288f977f249f3b2624747d10a3710aac3883657ab8b91e909186"
    "22ef6fc36bc3bba528cb6efda80c3e2d9483cb2700f8061e797c2d253f3e6db00d6a90c1590e9551213154e16abc4700"
    "b02f37b93838feafc7201fe6f88592e30882fdc95afea432b7cbedcc3da5a4d7adb82a4f29e38641ee7c770eacdd4f58"
    "91fb13924d1547d2cfc8a476b8fef6ae16b88232fb5199b03b6e5a75942289be7c56b59103c0553a132a6cdbfaac9b86"
    "ebbc71283577ce17a62d9f01170ab1cb",
    16,
)
D2 = int(
    "b4262d295a27027427874c4e90a60375a3ba31ba9829a28471a5127874aa00d217f1df0e49ed60da2bfb7fe8405c5898"
    "f625d1bb9d724f978d64a191e0972f33b62dddc32f75ce53f84ffb4e5d4caba9dada256aab06c79fa26b32ad444c6b47"
    "0c45055a8a8b4fc60ebb782bd8e38f09e7d2e0f0f5761c3d47f0e81e4b4d5de187ccc26daf3d2bf7c5c8b01d2a927f08"
    "4d6481aade1511e01ea5a2c017d8df44157f55e77933dd4d8dc7ea28b163e74073e4c052a39c90deb8dc1bab3d5b77b2"
    "99423fd91316cd0939c4518821d516445d113a1ec7ac1cc01a44b39907d9fd1a3d8dd4bb37744114d9fc69940462fc6c"
    "a5dd3135ef23c913952e63cc58bc35",
    16,
)

TEAM = "kvs-test.cloudflareaccess.com"
AUD = "aud-po-0123456789abcdef"
SETTINGS = {"team": TEAM, "aud": [AUD]}


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def int_b64u(i: int) -> str:
    return b64u(i.to_bytes((i.bit_length() + 7) // 8, "big"))


def jwk(kid, n):
    return {"kid": kid, "kty": "RSA", "alg": "RS256", "use": "sig", "e": int_b64u(E), "n": int_b64u(n)}


def sign(n, d, msg: bytes) -> bytes:
    k = (n.bit_length() + 7) // 8
    t = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(msg).digest()
    em = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big")


def make_jwt(email="tony@example.com", kid="k1", n=N1, d=D1, now=None, header=None, **claims):
    now = time.time() if now is None else now
    h = b64u(json.dumps({"alg": "RS256", "kid": kid, **(header or {})}).encode())
    body = {"aud": [AUD], "email": email, "exp": int(now) + 3600, "iat": int(now), "nbf": int(now),
            "iss": f"https://{TEAM}", "type": "app", **claims}
    body = {k: v for k, v in body.items() if v is not None}
    p = b64u(json.dumps(body).encode())
    return f"{h}.{p}.{b64u(sign(n, d, f'{h}.{p}'.encode()))}"


def certs(*pairs):
    return {"keys": [jwk(kid, n) for kid, n in pairs], "public_cert": {}, "public_certs": []}


class VerifierTest(unittest.TestCase):
    def test_settings(self):
        self.assertEqual(cf_access.team_domain("kvs"), "kvs.cloudflareaccess.com")
        self.assertEqual(cf_access.team_domain("https://KVS.cloudflareaccess.com/"), "kvs.cloudflareaccess.com")
        self.assertEqual(cf_access.normalize_access({"team": "kvs", "aud": "x"}), {"team": "kvs.cloudflareaccess.com", "aud": ["x"]})
        self.assertIsNone(cf_access.normalize_access({"team": "kvs", "aud": []}))
        self.assertIsNone(cf_access.normalize_access(None))

    def test_good_and_bad_tokens(self):
        urls = []
        v = cf_access.AccessVerifier(lambda u: urls.append(u) or certs(("k1", N1)))
        self.assertEqual(v.verify(make_jwt(email="Tony@Example.com"), SETTINGS), "tony@example.com")
        self.assertEqual(urls, [f"https://{TEAM}/cdn-cgi/access/certs"])
        self.assertEqual(v.verify(make_jwt(aud=AUD), SETTINGS), "tony@example.com")
        now = time.time()
        for bad in (
            make_jwt(aud=["other"]),
            make_jwt(iss="https://evil.cloudflareaccess.com"),
            make_jwt(exp=int(now) - 120),
            make_jwt(nbf=int(now) + 600),
            make_jwt(email=None, common_name="svc"),
            make_jwt(header={"alg": "none"}),
            make_jwt(kid="k1", n=N2, d=D2),  # 别的钥匙签的冒充 k1
            "a.b",
            "junk",
        ):
            self.assertIsNone(v.verify(bad, SETTINGS), bad[:40])
        good = make_jwt().split(".")
        payload = json.loads(base64.urlsafe_b64decode(good[1] + "=="))
        payload["email"] = "zane@example.com"
        tampered = f"{good[0]}.{b64u(json.dumps(payload).encode())}.{good[2]}"
        self.assertIsNone(v.verify(tampered, SETTINGS))

    def test_rotation_and_refetch_limit(self):
        t = [1_000_000.0]
        served = [certs(("k1", N1))]
        urls = []
        v = cf_access.AccessVerifier(lambda u: urls.append(u) or served[0], now=lambda: t[0])
        self.assertEqual(v.verify(make_jwt(now=t[0]), SETTINGS), "tony@example.com")
        served[0] = certs(("k1", N1), ("k2", N2))
        t[0] += 61
        self.assertEqual(v.verify(make_jwt(kid="k2", n=N2, d=D2, now=t[0]), SETTINGS), "tony@example.com")
        self.assertEqual(len(urls), 2)
        self.assertIsNone(v.verify(make_jwt(kid="kx", now=t[0]), SETTINGS))
        self.assertIsNone(v.verify(make_jwt(kid="ky", now=t[0]), SETTINGS))
        self.assertEqual(len(urls), 2)  # 乱造的 kid 一分钟内不重复去取
        t[0] += 3600
        self.assertEqual(v.verify(make_jwt(now=t[0]), SETTINGS), "tony@example.com")
        self.assertEqual(len(urls), 3)  # 缓存过一小时重取

    def test_fetch_failure_denies(self):
        def boom(u):
            raise OSError("offline")
        v = cf_access.AccessVerifier(boom)
        err = sys.stderr
        sys.stderr = open(os.devnull, "w")
        try:
            self.assertIsNone(v.verify(make_jwt(), SETTINGS))
        finally:
            sys.stderr.close()
            sys.stderr = err

    def test_roster(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            f = tmp / "users.json"
            f.write_text(json.dumps({"users": [
                {"email": "Zane@Example.com", "name": "Zane", "quote": "admin", "po": "editor", "tools": True},
                {"email": "tony@example.com", "quote": "viewer", "po": "viewer"},
                {"email": "gone@example.com", "po": "editor", "disabled": True},
                {"email": "bad", "po": "editor"},
            ]}), encoding="utf-8")
            r = cf_access.Roster()
            self.assertEqual(r.lookup(str(f), "zane@example.com")["po"], "editor")
            self.assertTrue(r.lookup(str(f), "ZANE@example.com")["tools"])
            self.assertEqual(r.lookup(str(f), "tony@example.com")["po"], "viewer")
            self.assertFalse(r.lookup(str(f), "tony@example.com")["tools"])
            self.assertIsNone(r.lookup(str(f), "gone@example.com")["po"])  # 停用 = 没有任何权限
            self.assertIsNone(r.lookup("", "zane@example.com"))
            self.assertIsNone(r.lookup(str(f), "someone@example.com"))
            # 「*@后缀」：没单独列出的人按这一行；单独列出的、停用的以自己那行为准
            f.write_text(json.dumps({"users": [
                {"email": "*@example.com", "quote": "viewer", "po": "viewer", "tools": True},
                {"email": "zane@example.com", "name": "Zane", "quote": "admin", "po": "editor", "tools": True},
                {"email": "gone@example.com", "disabled": True},
                {"email": "x*@example.com", "po": "editor"},
            ]}), encoding="utf-8")
            os.utime(f, (time.time() + 5, time.time() + 5))
            r = cf_access.Roster()
            self.assertEqual(r.lookup(str(f), "Someone@Example.com"), {"email": "someone@example.com", "name": "", "quote": "viewer", "po": "viewer", "tools": True})
            self.assertEqual(r.lookup(str(f), "zane@example.com")["po"], "editor")
            self.assertIsNone(r.lookup(str(f), "gone@example.com")["po"])
            self.assertIsNone(r.lookup(str(f), "a@other.com"))
        finally:
            shutil.rmtree(tmp)


HOST = "po.kvstek.com"
CF = {"Host": HOST, "Cf-Ray": "8abc-NRT", "Cf-Connecting-Ip": "203.0.113.9", "X-Forwarded-Proto": "https"}
PW = "测试 password-123"


class PoServerAccessTest(unittest.TestCase):
    """配了 access + usersFile 后：带有效凭证的人按名单的 po 权限；名单上没开的拒绝；没带凭证的照旧走密码。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.data = self.tmp / "data"
        self.data.mkdir()
        self.users = self.tmp / "users.json"
        self.users.write_text(json.dumps({"users": [
            {"email": "zane@example.com", "name": "Zane", "quote": "admin", "po": "editor", "tools": True},
            {"email": "tony@example.com", "name": "Tony", "quote": "viewer", "po": "viewer"},
            {"email": "quote-only@example.com", "quote": "viewer"},
        ]}), encoding="utf-8")
        self.cfg = self.tmp / "config.json"
        self.cfg.write_text(json.dumps({
            "password": po_server.hash_password(PW),
            "access": {"team": "kvs-test", "aud": [AUD]},
            "usersFile": str(self.users),
        }), encoding="utf-8")
        (self.data / "orders.json").write_text(json.dumps({"orders": [
            {"po": "90001", "supplier": "华晨", "status": "已下单"},
        ]}), encoding="utf-8")
        self.app = po_server.App(self.data, self.cfg, [HOST])
        self.app.verifier = cf_access.AccessVerifier(lambda u: certs(("k1", N1)))
        self.srv = po_server.make_server(self.app, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp)

    def req(self, method, path, headers, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r, data

    def as_(self, email, **claims):
        return {**CF, "Cf-Access-Jwt-Assertion": make_jwt(email=email, **claims), "Origin": f"https://{HOST}"}

    def orders(self, headers):
        r, body = self.req("GET", "/api/orders", headers)
        return r, (json.loads(body) if r.status == 200 else None)

    def test_roles_from_roster(self):
        r, doc = self.orders(self.as_("tony@example.com"))
        self.assertEqual(r.status, 200)
        self.assertFalse(doc["meta"]["can_edit"])
        self.assertTrue(doc["meta"]["via_access"])
        self.assertEqual(doc["meta"]["me"], "Tony")
        r, doc = self.orders(self.as_("zane@example.com"))
        self.assertTrue(doc["meta"]["can_edit"])
        self.assertEqual(doc["meta"]["me"], "Zane")
        upd = json.dumps({"key": "90001|华晨", "by": "Zane", "changes": {}, "note": "催了"}).encode()
        r, _ = self.req("POST", "/api/order/update", {**self.as_("zane@example.com"), "Content-Type": "application/json"}, upd)
        self.assertEqual(r.status, 200)
        r, _ = self.req("POST", "/api/order/update", {**self.as_("tony@example.com"), "Content-Type": "application/json"}, upd)
        self.assertEqual(r.status, 403)
        # 页面直接进（不跳密码页）；退出走 Cloudflare 的退出地址
        r, _ = self.req("GET", "/", self.as_("tony@example.com"))
        self.assertEqual(r.status, 200)
        r, _ = self.req("GET", "/logout", self.as_("tony@example.com"))
        self.assertEqual(r.getheader("Location"), "/cdn-cgi/access/logout")
        lines = [json.loads(x) for f in (self.data / "access").glob("*.jsonl") for x in f.read_text(encoding="utf-8").splitlines()]
        self.assertIn("tony@example.com", [x.get("user") for x in lines])

    def test_not_listed(self):
        for email in ("stranger@example.com", "quote-only@example.com"):
            r, body = self.req("GET", "/", self.as_(email))
            self.assertEqual(r.status, 403)
            self.assertIn("还没有开通".encode(), body)
            self.assertIn(b"/cdn-cgi/access/logout", body)
            r, _ = self.req("GET", "/api/orders", self.as_(email))
            self.assertEqual(r.status, 403)
        r, body = self.req("GET", "/", self.as_("<b>x</b>@example.com"))
        self.assertNotIn(b"<b>x</b>", body)

    def test_invalid_token_falls_back_to_password(self):
        now = time.time()
        for h in (self.as_("zane@example.com", exp=int(now) - 600), {**CF, "Cf-Access-Jwt-Assertion": "junk"}):
            r, _ = self.req("GET", "/api/orders", h)
            self.assertEqual(r.status, 401)
        r, _ = self.req("GET", "/api/orders", {**self.as_("zane@example.com"), "Host": "other.example.com"})
        self.assertEqual(r.status, 421)

    def test_keepalive_does_not_leak_identity(self):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            c.request("GET", "/api/orders", headers=self.as_("zane@example.com"))
            r = c.getresponse()
            self.assertTrue(json.loads(r.read())["meta"]["can_edit"])
            c.request("GET", "/api/orders", headers=self.as_("tony@example.com"))
            r = c.getresponse()
            self.assertFalse(json.loads(r.read())["meta"]["can_edit"])
            c.request("GET", "/api/orders", headers=CF)
            r = c.getresponse()
            r.read()
            self.assertEqual(r.status, 401)
        finally:
            c.close()


if __name__ == "__main__":
    unittest.main()
