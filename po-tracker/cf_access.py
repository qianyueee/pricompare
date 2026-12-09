"""Cloudflare Access 邮箱登录 + 人员名单（只用 Python 标准库；和 pricompare 的 cfAccess.ts / roster.ts 同一套规则）。

- Cloudflare 登录（邮箱验证码）成功后，每个请求都带 Cf-Access-Jwt-Assertion 头：Cloudflare 签名的 JWT（RS256）。
  这里用团队公钥验签（https://<团队>.cloudflareaccess.com/cdn-cgi/access/certs，缓存 1 小时，
  遇到不认识的 kid 至多每分钟重取一次），再核对签发方、AUD、有效期，拿到登录邮箱。
- 人员名单：报价页、PO 页、工具页共用一个 JSON（pricompare config.json 的 usersFile 指过去），按邮箱给每个网页的权限：
  {"users": [{"email": "...", "name": "Tony", "quote": "viewer", "po": "viewer", "tools": false}, ...]}
  po：editor / viewer / 空 = 不开；tools：true / false；disabled: true 一律拒绝。
  email 写成 "*@kvstek.com" = 这个后缀下没单独列出的人都按这一行（单独列出的人以自己那行为准）。
- 配置（access、usersFile）也在 pricompare 的 config.json 里：{"access": {"team": "kvs", "aud": ["..."]}, "usersFile": "~/apps/kvs-users.json"}

工具页（~/apps/pdf-locator-app）放一份同样的文件，规则一致。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import ssl
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Callable

JWT_HEADER = "cf-access-jwt-assertion"
CERTS_TTL = 3600
REFETCH_MIN = 60
CLOCK_SKEW = 60
# SHA-256 的 DigestInfo 前缀（RFC 8017 9.2）
_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


def team_domain(team: str) -> str:
    t = re.sub(r"/.*$", "", re.sub(r"^https?://", "", (team or "").strip().lower()))
    if not t:
        return ""
    return t if "." in t else f"{t}.cloudflareaccess.com"


def normalize_access(raw) -> dict | None:
    """{"team": ..., "aud": [...]} → {"team": 域名, "aud": [...]}；缺 team 或 aud 返回 None（= 没开邮箱登录）。"""
    if not isinstance(raw, dict):
        return None
    team = team_domain(raw.get("team")) if isinstance(raw.get("team"), str) else ""
    aud = raw.get("aud")
    aud = [a.strip() for a in (aud if isinstance(aud, list) else [aud]) if isinstance(a, str) and a.strip()]
    if not team or not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", team) or not aud:
        return None
    return {"team": team, "aud": aud}


def _b64url(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _b64url_json(s: str) -> dict | None:
    try:
        v = json.loads(_b64url(s))
    except (ValueError, UnicodeDecodeError):
        return None
    return v if isinstance(v, dict) else None


def rsa_sha256_verify(n: int, e: int, msg: bytes, sig: bytes) -> bool:
    """RSASSA-PKCS1-v1_5 + SHA-256 验签：按 RFC 8017 8.2.2 把期望的编码整段造出来再整段比较（不解析填充，防伪造）。"""
    k = (n.bit_length() + 7) // 8
    if k < 256 or len(sig) != k:  # 至少 2048 位
        return False
    s = int.from_bytes(sig, "big")
    if s >= n:
        return False
    em = pow(s, e, n).to_bytes(k, "big")
    t = _SHA256_PREFIX + hashlib.sha256(msg).digest()
    expected = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return hmac.compare_digest(em, expected)


def _default_fetch(url: str):
    try:
        import certifi  # pdf-locator 的 .venv 里有；没有就用系统证书
        ctx = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        ctx = ssl.create_default_context()
    req = urllib.request.Request(url, headers={"User-Agent": "kvs-access-check"})
    with urllib.request.urlopen(req, timeout=10, context=ctx) as r:
        return json.loads(r.read())


class AccessVerifier:
    def __init__(self, fetch: Callable[[str], object] = _default_fetch, now: Callable[[], float] = time.time):
        self.fetch = fetch
        self.now = now
        self.lock = threading.Lock()
        self.sets: dict[str, tuple[dict[str, tuple[int, int]], float]] = {}
        self.last_try: dict[str, float] = {}

    def _refresh(self, team: str) -> None:
        self.last_try[team] = self.now()
        body = self.fetch(f"https://{team}/cdn-cgi/access/certs")
        keys: dict[str, tuple[int, int]] = {}
        for jwk in (body.get("keys") if isinstance(body, dict) else None) or []:
            if not isinstance(jwk, dict) or jwk.get("kty") != "RSA" or not isinstance(jwk.get("kid"), str):
                continue
            try:
                keys[jwk["kid"]] = (int.from_bytes(_b64url(jwk["n"]), "big"), int.from_bytes(_b64url(jwk["e"]), "big"))
            except (KeyError, TypeError, ValueError):
                continue
        if not keys:
            raise ValueError("Cloudflare 公钥列表是空的")
        self.sets[team] = (keys, self.now())

    def _key(self, team: str, kid: str):
        with self.lock:
            got = self.sets.get(team)
            fresh = bool(got) and self.now() - got[1] < CERTS_TTL
            if fresh and kid in got[0]:
                return got[0][kid]
            if not fresh or self.now() - self.last_try.get(team, 0) >= REFETCH_MIN:
                try:
                    self._refresh(team)
                except Exception as e:  # 取不到就当验不过，不让请求出错
                    sys.stderr.write(f"Cloudflare Access 公钥更新失败（{team}）：{e}\n")
            got = self.sets.get(team)
            return got[0].get(kid) if got else None

    def verify(self, token: str, settings: dict) -> str | None:
        """核对通过返回登录邮箱（小写），否则 None。"""
        parts = (token or "").split(".")
        if len(parts) != 3 or len(token) > 16384:
            return None
        h, p, s = parts
        header, payload = _b64url_json(h), _b64url_json(p)
        if not header or not payload or header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
            return None
        key = self._key(settings["team"], header["kid"])
        if not key:
            return None
        try:
            sig = _b64url(s)
        except ValueError:
            return None
        if not rsa_sha256_verify(key[0], key[1], f"{h}.{p}".encode("ascii"), sig):
            return None
        now = self.now()
        if payload.get("iss") != f"https://{settings['team']}":
            return None
        aud = payload.get("aud")
        aud = aud if isinstance(aud, list) else [aud]
        if not any(isinstance(a, str) and a in settings["aud"] for a in aud):
            return None
        exp, nbf = payload.get("exp"), payload.get("nbf")
        if not isinstance(exp, (int, float)) or exp + CLOCK_SKEW < now:
            return None
        if isinstance(nbf, (int, float)) and nbf - CLOCK_SKEW > now:
            return None
        email = payload.get("email")
        if not isinstance(email, str) or "@" not in email:
            return None
        return email.strip().lower()


def parse_roster(raw) -> dict[str, dict]:
    out: dict[str, dict] = {}
    users = raw.get("users") if isinstance(raw, dict) else None
    for u in users if isinstance(users, list) else []:
        if not isinstance(u, dict):
            continue
        email = u.get("email").strip().lower() if isinstance(u.get("email"), str) else ""
        if "@" not in email or email.find("*") > 0 or (email.startswith("*") and not email.startswith("*@")):
            continue
        if u.get("disabled") is True:  # 停用的人记成没有任何权限，不会再落到「*@后缀」那一行上
            out[email] = {"email": email, "name": "", "quote": None, "po": None, "tools": False}
            continue
        out[email] = {
            "email": email,
            "name": u.get("name").strip() if isinstance(u.get("name"), str) else "",
            "quote": u.get("quote") if u.get("quote") in ("admin", "editor", "viewer") else None,
            "po": u.get("po") if u.get("po") in ("editor", "viewer") else None,
            "tools": u.get("tools") is True,
        }
    return out


def find_user(users: dict[str, dict], email: str) -> dict | None:
    """先找这个邮箱自己那一行，没有再找「*@后缀」那一行。"""
    e = (email or "").strip().lower()
    if e in users:
        return users[e]
    at = e.rfind("@")
    d = users.get("*" + e[at:]) if at > 0 else None
    return {**d, "email": e} if d else None


class Roster:
    """按文件修改时间缓存（至多每 2 秒看一次）；文件读坏了沿用上一次的名单。"""

    def __init__(self, now: Callable[[], float] = time.time):
        self.now = now
        self.lock = threading.Lock()
        self.path = ""
        self.mtime = -1.0
        self.checked = 0.0
        self.users: dict[str, dict] = {}

    def lookup(self, path: str, email: str) -> dict | None:
        if not path:
            return None
        with self.lock:
            if path != self.path or self.now() - self.checked >= 2:
                self._reload(path)
            return find_user(self.users, email)

    def _reload(self, path: str) -> None:
        self.checked = self.now()
        try:
            p = Path(path).expanduser()
            m = p.stat().st_mtime
            if path == self.path and m == self.mtime:
                return
            self.users = parse_roster(json.loads(p.read_text(encoding="utf-8")))
            self.path, self.mtime = path, m
        except (OSError, ValueError) as e:
            if path != self.path:  # 换了文件但新文件读不了：不能沿用旧文件的名单
                self.users, self.path, self.mtime = {}, path, -1.0
            sys.stderr.write(f"读取人员名单 {path} 失败：{e}\n")
