# KVS 主页（portal）

`portal.kavis-tech.com`：邮箱验证码（Cloudflare Access）登录后，按人员名单列出这个人能进的网页：
报价比价（quote）、PO 跟单（po）、PDF 工具（tools），并标明「可改 / 只看 / 能用」。点了直接进去，同一个 Access 应用里不用再输验证码。

```
portal_server.py   网页服务（127.0.0.1:8793），只用标准库；验签和名单用 ../po-tracker/cf_access.py（Mac 上拷一份放同目录）
deploy/local.kvs-portal.plist   LaunchAgent（开机自启、退出自动拉起）
tests/test_portal.py            python3 -m unittest discover -s tests
```

- 配置都在 pricompare 的 `config.json`：`access`（团队名 + AUD）和 `usersFile`（人员名单，三个网页共用，格式见 `src/server/roster.ts`）。
- 入口地址按主页自己的域名换前缀（portal.kavis-tech.com → quote/po/tools.kavis-tech.com）。
- 本机直接打开 `http://localhost:8793/` 列出全部入口（不经登录）。
- 上线要三处：Netfirms 加 CNAME `portal` → `saas.kvstek.com`；Cloudflare（kvstek.com）Custom Hostnames 加 `portal.kavis-tech.com`；
  Access 应用里加这个 public hostname；Mac 上 cloudflared.yml 加 ingress `portal.kavis-tech.com → http://127.0.0.1:8793` 并重启通道。
