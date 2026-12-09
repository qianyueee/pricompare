#!/usr/bin/env python3
"""主页（portal.kavis-tech.com）：邮箱登录后，按人员名单列出这个人能进的网页（报价比价、PO 跟单、PDF 工具）。

  python3 portal_server.py --config ~/apps/pricompare-data/config.json --host portal.kavis-tech.com [--port 8793]

- 只用 Python 标准库；只监听 127.0.0.1，外面的人只能经 Cloudflare 通道（cloudflared → 127.0.0.1:8793）进来。
- 登录交给 Cloudflare Access（邮箱验证码）：主页和三个网页放在同一个 Access 应用里，登一次都能进。
  这里用 cf_access.py 核对 Cf-Access-Jwt-Assertion，再按人员名单（pricompare config.json 的 usersFile）决定显示哪几个入口：
  quote：admin / editor = 可改，viewer = 只看；po：editor = 可改，viewer = 只看；tools：true = 能用。
- 入口地址按主页自己的域名换前缀：portal.kavis-tech.com → quote/po/tools.kavis-tech.com。
- 本机直接打开（Host 是 localhost、没有 cf-* 头）列出全部入口，方便自查。
- 没有任何数据、不能改任何东西，只读名单；名单和 config.json 改了几秒内生效。
"""
from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.path.append(str(HERE.parent / "po-tracker"))  # 仓库里和 PO 页共用一份；Mac 上 cf_access.py 拷在本目录
import cf_access  # noqa: E402

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
LOOPBACK = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

# 入口：(名单里的键, 子域名前缀, 标题, 说明)
SITES = [
    ("quote", "quote", "报价比价", "供应商报价汇总、比价、复制和导出汇总表"),
    ("po", "po", "PO 跟单", "PO 列表、交期提醒、跟进记录、Invoice 和采购订单"),
    ("tools", "tools", "PDF 工具", "图纸去标识、图纸字段提取、KLA PO 提取成跟单表"),
]


def level(key: str, user: dict | None) -> str:
    """这个人在这个网页上的权限，显示用；空 = 没开。user 为 None 表示本机（全部）。"""
    if user is None:
        return "本机"
    v = user.get(key)
    if key == "tools":
        return "能用" if v is True else ""
    if v in ("admin", "editor"):
        return "可改"
    if v == "viewer":
        return "只看"
    return ""


def page(title: str, body: str, status_note: str = "") -> str:
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>{html.escape(title)}</title>
<style>
  :root {{ --bg: #f5f6f8; --card: #fff; --fg: #1f2329; --muted: #646a73; --line: #e4e6eb; --accent: #3370ff; }}
  @media (prefers-color-scheme: dark) {{
    :root {{ --bg: #1b1c1f; --card: #26272b; --fg: #e8e9eb; --muted: #a1a5ad; --line: #36383e; --accent: #6b9bff; }}
  }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; min-height: 100vh; background: var(--bg); color: var(--fg);
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }}
  main {{ max-width: 720px; margin: 0 auto; padding: 48px 20px; }}
  header {{ display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }}
  h1 {{ font-size: 22px; margin: 0; }}
  .who {{ color: var(--muted); font-size: 14px; word-break: break-all; }}
  .who a {{ color: var(--accent); margin-left: 10px; text-decoration: none; }}
  .grid {{ display: grid; gap: 14px; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }}
  a.card {{ display: block; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px 18px 16px;
    color: inherit; text-decoration: none; transition: border-color .15s, transform .15s; }}
  a.card:hover, a.card:focus-visible {{ border-color: var(--accent); transform: translateY(-1px); outline: none; }}
  .name {{ font-size: 17px; font-weight: 600; display: flex; align-items: center; justify-content: space-between; gap: 8px; }}
  .tag {{ font-size: 12px; font-weight: 500; color: var(--accent); border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; white-space: nowrap; }}
  .desc {{ color: var(--muted); font-size: 13px; line-height: 1.6; margin-top: 8px; }}
  .note {{ background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 24px; line-height: 1.7; word-break: break-all; }}
  .note a {{ color: var(--accent); }}
</style>
</head>
<body>
<main>
{body}
</main>
</body>
</html>
"""


def home_page(name: str, email: str, cards: list[tuple[str, str, str, str]], local: bool) -> str:
    who = html.escape(name or email)
    sub = f'{html.escape(email)}<a href="/cdn-cgi/access/logout">退出</a>' if not local else "本机打开（不经登录，列出全部）"
    items = "\n".join(
        f'<a class="card" href="{html.escape(url)}"><div class="name">{html.escape(title)}<span class="tag">{html.escape(tag)}</span></div>'
        f'<div class="desc">{html.escape(desc)}</div></a>'
        for title, url, tag, desc in cards
    )
    if not cards:
        items = '<div class="note">名单上还没有给你开任何网页，请联系管理员。</div>'
    body = f"""<header><h1>你好，{who}</h1><div class="who">{sub}</div></header>
<div class="grid">
{items}
</div>"""
    return page("KVS 主页", body)


def note_page(text_html: str) -> str:
    return page("KVS 主页", f'<header><h1>KVS 主页</h1></header>\n<div class="note">{text_html}</div>')


class App:
    def __init__(self, config: Path, hosts: list[str]):
        self.config = config
        self.hosts = {h.lower() for h in hosts}
        self.verifier = cf_access.AccessVerifier()
        self.roster = cf_access.Roster()

    def shared_config(self) -> dict:
        try:
            cfg = json.loads(self.config.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return cfg if isinstance(cfg, dict) else {}


class Handler(BaseHTTPRequestHandler):
    server_version = "kvs-portal"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    app: App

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
        if self.host not in LOCAL_HOSTS:
            return True
        return any(k.lower().startswith(("cf-", "tailscale-")) for k in self.headers.keys())

    def send(self, status: int, body: str, ctype: str = "text/html; charset=utf-8", headers: dict | None = None) -> None:
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.send_header("Content-Security-Policy", CSP)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass

    def log(self, msg: str) -> None:
        ip = self.header("cf-connecting-ip") or self.client_address[0]
        sys.stderr.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {msg} ip={ip} host={self.host}\n")

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        self.send(405, "method not allowed", "text/plain; charset=utf-8")

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/healthz":
            return self.send(200, "ok", "text/plain; charset=utf-8")
        if self.client_address[0] not in LOOPBACK:
            return self.send(403, "forbidden", "text/plain; charset=utf-8")
        if self.public and self.host not in self.app.hosts:
            return self.send(421, "unknown host", "text/plain; charset=utf-8")
        if self.public and self.header("x-forwarded-proto").lower() == "http":
            self.send_response(308)
            self.send_header("Location", f"https://{self.host}{self.path}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path == "/robots.txt":
            return self.send(200, "User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8")
        if path not in ("/", "/index.html"):
            return self.send(404, note_page('没有这个页面。<a href="/">回主页</a>'))

        domain = self.host[len("portal."):] if self.host.startswith("portal.") else "kavis-tech.com"
        if not self.public:
            cards = [(t, f"https://{sub}.{domain}", "本机", d) for _, sub, t, d in SITES]
            return self.send(200, home_page("本机", "", cards, local=True))

        cfg = self.app.shared_config()
        settings = cf_access.normalize_access(cfg.get("access"))
        token = self.header(cf_access.JWT_HEADER)
        email = self.app.verifier.verify(token, settings) if settings and token else None
        if not email:
            self.log("portal no-login")
            return self.send(401, note_page("请用邮箱验证码登录后再打开这个页面（邮箱登录还没开通时请联系管理员）。"))
        users_file = cfg.get("usersFile") if isinstance(cfg.get("usersFile"), str) else ""
        user = self.app.roster.lookup(users_file, email)
        if not user:
            self.log(f"portal not-listed email={email}")
            return self.send(403, note_page(
                f"邮箱 <b>{html.escape(email)}</b> 还没有开通。请联系管理员开通，或者 "
                '<a href="/cdn-cgi/access/logout">换个邮箱登录</a>。'))
        cards = []
        for key, sub, title, desc in SITES:
            tag = level(key, user)
            if tag:
                cards.append((title, f"https://{sub}.{domain}", tag, desc))
        self.log(f"portal page email={email} sites={len(cards)}")
        return self.send(200, home_page(user.get("name") or "", email, cards, local=False))


def make_server(app: App, port: int) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"app": app})
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    srv.daemon_threads = True
    return srv


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="KVS 主页（按人员名单列出能进的网页）")
    ap.add_argument("--port", type=int, default=8793)
    ap.add_argument("--config", type=Path, required=True, help="pricompare 的 config.json（读 access、usersFile）")
    ap.add_argument("--host", action="append", default=[], help="允许的对外域名，可写多次，如 portal.kavis-tech.com")
    a = ap.parse_args(argv)
    app = App(a.config.expanduser(), a.host)
    srv = make_server(app, a.port)
    sys.stderr.write(f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} kvs-portal 启动 127.0.0.1:{a.port} 域名 {sorted(app.hosts)}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
