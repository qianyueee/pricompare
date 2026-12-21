import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterData, type MasterOp } from '@engine/index'
import { AccessLog } from '../../src/server/access'
import { AccessVerifier } from '../../src/server/cfAccess'
import { DEFAULT_AUTH, type AuthConfig } from '../../src/server/auth'
import { createHandler } from '../../src/server/http'
import { hashPassword } from '../../src/server/password'
import { DataStore } from '../../src/server/store'
import type { OpsSince, PostOpResponse, VersionEvent, VisitsReport } from '@shared/serverApi'
import { makeQuote } from '../fixtures/rows'
import { AUD, TEAM, certs, makeJwt, makeKey } from './accessJwt'

const accessKey = makeKey('kid-test')

function row(vals: Record<number, MasterCell>) {
  const cells = Array.from({ length: KK_COL_COUNT }, () => null as MasterCell)
  for (const [k, v] of Object.entries(vals)) cells[Number(k)] = v
  return { cells }
}

const seedMaster = (): MasterData => ({
  rows: [row({ 0: 1, 1: '20261001 A', 3: 'P-1', 6: 10, 9: 100 }), row({ 0: 2, 1: '20261001 A', 3: 'P-2', 6: 5 })],
  sheetName: 'KK询价汇总',
  passthrough: [],
  sourceFileName: 'KK询价汇总表20261012.xlsm',
  importedAt: 1,
})

let dir: string
let store: DataStore
let server: Server
let port: number
let tunnelServer: Server
let tunnelPort: number
let auth: AuthConfig
let closeHandler: () => void
let accessLog: AccessLog

async function start() {
  store = new DataStore(join(dir, 'data'))
  await store.open()
  const web = join(dir, 'web')
  await mkdir(join(web, 'assets'), { recursive: true })
  await writeFile(join(web, 'index.html'), '<html><head><title>t</title></head><body></body></html>')
  await writeFile(join(web, 'assets', 'a.js'), 'console.log(1)')
  accessLog = new AccessLog(join(dir, 'data', 'access'))
  const h = createHandler({
    store,
    auth: () => auth,
    staticDir: web,
    accessLog,
    accessVerifier: new AccessVerifier(async () => certs(accessKey)),
  })
  closeHandler = h.close
  server = createServer((req, res) => void h.handler(req, res))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  tunnelServer = createServer((req, res) => void h.handler(req, res, 'tunnel'))
  await new Promise<void>((r) => tunnelServer.listen(0, '127.0.0.1', r))
  tunnelPort = (tunnelServer.address() as AddressInfo).port
}

async function stop() {
  closeHandler()
  await new Promise<void>((r) => server.close(() => r()))
  await new Promise<void>((r) => tunnelServer.close(() => r()))
}

interface Res {
  status: number
  body: unknown
  text: string
  headers: IncomingHttpHeaders
}

/** body 是字符串时原样发（登录表单），否则按 JSON 发；via = 'tunnel' 时发到 cloudflared 专用的通道端口 */
function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  via: 'direct' | 'tunnel' = 'direct',
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const req = request(
      {
        host: '127.0.0.1',
        port: via === 'tunnel' ? tunnelPort : port,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(method === 'GET' ? {} : { 'x-pri-client': '1' }),
          ...headers,
        },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => (text += c))
        res.on('end', () => {
          let parsed: unknown = null
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = null
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
        })
      },
    )
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

const postOp = (baseVersion: number, op: MasterOp, opId = Math.random().toString(36).slice(2), headers = {}) =>
  call('POST', '/api/ops', { baseVersion, opId, op }, headers)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pri-server-'))
  auth = { ...DEFAULT_AUTH, editors: ['zane@example.com'], viewers: ['tony@example.com'] }
  await start()
  const r = await call('POST', '/api/master/import', { master: seedMaster(), file: { name: 'kk.xlsm', b64: 'AAAA' } })
  expect(r.status).toBe(200)
})

afterEach(async () => {
  await stop()
  await rm(dir, { recursive: true, force: true })
})

describe('pricompare 服务', () => {
  it('导入后可读总表和原件，版本号 1', async () => {
    const m = await call('GET', '/api/master')
    expect(m.body).toMatchObject({ version: 1, master: { sourceFileName: 'KK询价汇总表20261012.xlsm' } })
    const f = await call('GET', '/api/master/file')
    expect(f.body).toEqual({ name: 'kk.xlsm', b64: 'AAAA' })
  })

  it('改格：版本 +1，写进 master.json 和历史，重启后还在', async () => {
    const r = await postOp(1, { kind: 'setCells', cells: [{ row: 1, col: 10, value: 88 }] })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ applied: true, version: 2, changedCells: 2 }) // K 列 + H 跟着重算
    const saved = JSON.parse(await readFile(join(dir, 'data', 'master.json'), 'utf8'))
    expect(saved.version).toBe(2)
    expect(saved.master.rows[1].cells[10]).toBe(88)
    expect(saved.master.rows[1].cells[7]).toBe(88) // H = 各家平均（只有 K 一家）
    const hist = await call('GET', '/api/history?limit=5')
    expect((hist.body as { summary: string }[]).map((h) => h.summary)).toEqual(['改 1 格', '整表更新：KK询价汇总表20261012.xlsm'])
    await stop()
    await start()
    const m = await call('GET', '/api/master')
    expect(m.body).toMatchObject({ version: 2 })
    expect((m.body as { master: MasterData }).master.rows[1]!.cells[10]).toBe(88)
  })

  it('同一个 opId 重发不会应用两次', async () => {
    const op: MasterOp = { kind: 'setCells', cells: [{ row: 0, col: 9, value: 101 }] }
    const a = await postOp(1, op, 'same-id')
    const b = await postOp(1, op, 'same-id')
    expect((a.body as PostOpResponse).version).toBe(2)
    expect((b.body as PostOpResponse).version).toBe(2)
    expect(store.getVersion()).toBe(2)
  })

  it('后台并入和网页改格交错：改格基于旧版本仍落到同一行', async () => {
    // 后台（命令行）先并入 CL 的报价
    const merge: MasterOp = {
      kind: 'merge',
      quotes: [makeQuote('P-2', { rev: '', qty: 5, amount: 66 })],
      options: { batch: '20261001 A', vendorSlot: 11, vendorId: 'cl', vendorDisplay: 'CL' },
    }
    const m = await postOp(1, merge, 'merge-1', { 'x-pri-source': 'cli' })
    expect(m.body).toMatchObject({ applied: true, version: 2, merge: { fill: 1 } })
    // 网页端还停在版本 1，改 P-1 的 HC 价
    const e = await postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 95 }] })
    expect(e.body).toMatchObject({ applied: true, version: 3 })
    const snap = store.snapshot()
    expect(snap.master!.rows[0]!.cells[9]).toBe(95)
    expect(snap.master!.rows[1]!.cells[11]).toBe(66)
    // 增量追上：版本 1 之后的两步
    const since = (await call('GET', '/api/ops?since=1')).body as OpsSince
    expect('ops' in since && since.ops.map((o) => o.opId)).toEqual(['merge-1', expect.any(String)])
  })

  it('删行要求基于最新版本，否则 409 让网页刷新', async () => {
    await postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 95 }] })
    const stale = await postOp(1, { kind: 'deleteRows', rows: [0] })
    expect(stale.status).toBe(409)
    expect(stale.body).toMatchObject({ applied: false, reason: 'conflict', version: 2 })
    const ok = await postOp(2, { kind: 'deleteRows', rows: [0] })
    expect(ok.body).toMatchObject({ applied: true, version: 3 })
    // 删行之后，基于旧版本的改格也会被挡住（行号已经变了）
    const afterShift = await postOp(2, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 1 }] })
    expect(afterShift.status).toBe(409)
  })

  it('没有改动的操作不加版本', async () => {
    const r = await postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 100 }] })
    expect(r.body).toMatchObject({ applied: false, reason: 'unchanged', version: 1 })
  })

  it('主端口上带 Cloudflare 的头一律拒绝：经 Funnel 伪造 Access 邮箱拿不到编辑权', async () => {
    const ts = 'mac.tail0000.ts.net'
    auth = { ...auth, hosts: [ts], password: await hashPassword('KVS_test1') }
    const forged = { host: ts, 'tailscale-funnel-request': '?1', 'cf-access-authenticated-user-email': 'zane@example.com' }
    expect((await call('GET', '/api/session', undefined, forged)).status).toBe(403)
    expect((await postOp(1, { kind: 'deleteRows', rows: [0] }, 'f1', forged)).status).toBe(403)
    expect((await call('GET', '/', undefined, { ...forged, 'cf-access-authenticated-user-email': '', 'cf-ray': 'x' })).status).toBe(403)
    expect((await call('GET', '/api/master', undefined, { 'cf-access-authenticated-user-email': 'zane@example.com', 'cf-ray': 'x' })).status).toBe(403)
    expect(store.getVersion()).toBe(1)
  })

  it('经 Cloudflare 通道端口：域名在 hosts、配了密码才出登录页；输对只读；Access 头不认；本机也不当本机', async () => {
    const domain = 'quote.example.com'
    const cf = { host: domain, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }
    const via = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      call(method, path, body, { ...cf, ...headers }, 'tunnel')
    const login = (password: string) =>
      via('POST', '/login', `password=${encodeURIComponent(password)}`, {
        'content-type': 'application/x-www-form-urlencoded',
        'x-pri-client': '',
      })
    // 没配密码、域名没列进 hosts：都拒绝
    expect((await via('GET', '/')).status).toBe(403)
    auth = { ...auth, password: await hashPassword('KVS_test1') }
    expect((await via('GET', '/')).status).toBe(403)
    expect((await login('KVS_test1')).status).toBe(403)

    auth = { ...auth, hosts: [domain] }
    const page = await via('GET', '/')
    expect(page.status).toBe(200)
    expect(page.text).toContain('action="/login"')
    expect((await via('GET', '/api/master')).status).toBe(401)
    expect((await via('GET', '/assets/a.js')).text).toContain('action="/login"')
    // Access 邮箱头、Tailscale 登录名、localhost 都不认
    expect((await via('GET', '/api/master', undefined, { 'cf-access-authenticated-user-email': 'zane@example.com' })).status).toBe(401)
    expect((await via('GET', '/api/master', undefined, { 'tailscale-user-login': 'zane@example.com' })).status).toBe(401)
    expect((await call('GET', '/api/master', undefined, {}, 'tunnel')).status).toBe(403)

    const ok = await login('KVS_test1')
    expect(ok.status).toBe(303)
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!
    const me = { cookie, origin: `https://${domain}` }
    expect((await via('GET', '/api/session', undefined, me)).body).toMatchObject({ user: '密码登录', role: 'viewer' })
    expect((await via('GET', '/api/master', undefined, me)).status).toBe(200)
    const asset = await via('GET', '/assets/a.js', undefined, me)
    expect(asset.text).toBe('console.log(1)')
    expect(asset.headers['cache-control']).toMatch(/^private/)
    const del = await via('POST', '/api/ops', { baseVersion: 1, opId: 'cf1', op: { kind: 'deleteRows', rows: [0] } }, me)
    expect(del.status).toBe(403)
    expect(del.body).toMatchObject({ error: '只读账号不能修改总表' })
    // 同一个 cookie 换个没列的域名不认
    expect((await via('GET', '/api/master', undefined, { ...me, host: 'other.example.com' })).status).toBe(403)
    expect(store.getVersion()).toBe(1)
  })

  it('Cloudflare Access 邮箱登录：验过签、在名单上按名单的角色；不在名单上拒绝；主端口不认', async () => {
    const domain = 'quote.example.com'
    const usersFile = join(dir, 'users.json')
    await writeFile(
      usersFile,
      JSON.stringify({
        users: [
          { email: 'Zane@Example.com', name: 'Zane', quote: 'admin', po: 'editor', tools: true },
          { email: 'tony@example.com', name: 'Tony', quote: 'viewer', po: 'viewer', tools: false },
          { email: 'po-only@example.com', name: '只看 PO', po: 'viewer' },
          { email: 'gone@example.com', quote: 'editor', disabled: true },
        ],
      }),
    )
    auth = { ...auth, hosts: [domain], password: await hashPassword('KVS_test1'), access: { team: TEAM, aud: [AUD] }, usersFile }
    const cf = { host: domain, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }
    const as = (email: string, claims = {}) => ({ ...cf, 'cf-access-jwt-assertion': makeJwt(accessKey, { email, ...claims }) })
    const via = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      call(method, path, body, { origin: `https://${domain}`, ...headers }, 'tunnel')

    expect((await via('GET', '/api/session', as('zane@example.com'))).body).toMatchObject({ user: 'zane@example.com', role: 'editor' })
    expect((await via('GET', '/api/session', as('tony@example.com'))).body).toMatchObject({ user: 'tony@example.com', role: 'viewer' })
    const del = (h: Record<string, string>, id: string) =>
      via('POST', '/api/ops', h, { baseVersion: 1, opId: id, op: { kind: 'setCells', cells: [{ row: 0, col: 9, value: 120 }] } })
    expect((await del(as('tony@example.com'), 't1')).status).toBe(403)
    const edit = await del(as('zane@example.com'), 'z1')
    expect(edit.status).toBe(200)
    expect(store.getVersion()).toBe(2)
    expect((await store.history(1))[0]).toMatchObject({ user: 'zane@example.com' })
    // 页面也直接进，不出密码页
    const page = await via('GET', '/', as('tony@example.com'))
    expect(page.status).toBe(200)
    expect(page.text).not.toContain('action="/login"')

    // 不在名单上、名单上但没开报价页、已停用：一律拒绝，页面告诉他找管理员；带着旧密码 cookie 也不放
    for (const email of ['stranger@example.com', 'po-only@example.com', 'gone@example.com']) {
      const r = await via('GET', '/', as(email))
      expect(r.status).toBe(403)
      expect(r.text).toContain('还没有开通')
      expect(r.text).toContain('/cdn-cgi/access/logout')
      expect((await via('GET', '/api/master', as(email))).status).toBe(403)
    }
    const ok = await via('POST', '/login', { ...cf, 'content-type': 'application/x-www-form-urlencoded', 'x-pri-client': '' }, 'password=KVS_test1')
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!
    expect((await via('GET', '/api/master', { ...as('stranger@example.com'), cookie })).status).toBe(403)
    // 邮箱里的 HTML 不会被当成标签
    expect((await via('GET', '/', as('<b>x</b>@example.com'))).text).not.toContain('<b>x</b>')

    // 凭证无效（过期、AUD 不对、乱写）：当作没登录 Cloudflare，照旧走密码
    const now = Math.floor(Date.now() / 1000)
    expect((await via('GET', '/api/master', as('zane@example.com', { exp: now - 600 }))).status).toBe(401)
    expect((await via('GET', '/api/master', as('zane@example.com', { aud: ['x'] }))).status).toBe(401)
    expect((await via('GET', '/api/master', { ...cf, 'cf-access-jwt-assertion': 'junk' })).status).toBe(401)
    expect((await via('GET', '/api/session', { ...cf, cookie })).body).toMatchObject({ user: '密码登录', role: 'viewer' })

    // 主端口（Funnel / 本机）上带 Access 凭证：照旧一律拒绝
    expect((await call('GET', '/api/session', undefined, as('zane@example.com'))).status).toBe(403)
    expect((await call('GET', '/api/session', undefined, { 'cf-access-jwt-assertion': makeJwt(accessKey, { email: 'zane@example.com' }) })).status).toBe(403)
    // 域名不在 hosts 里也不认
    expect((await via('GET', '/api/session', { ...as('zane@example.com'), host: 'other.example.com' })).status).toBe(403)

    // 名单改了几秒内生效（缓存按文件修改时间）；「*@后缀」给没单独列出的人默认权限
    await writeFile(
      usersFile,
      JSON.stringify({
        users: [
          { email: 'tony@example.com', quote: 'editor' },
          { email: '*@staff.example.com', quote: 'viewer' },
          { email: 'boss@staff.example.com', quote: 'admin' },
          { email: 'gone@staff.example.com', disabled: true },
        ],
      }),
    )
    const later = new Date(Date.now() + 5_000)
    await (await import('node:fs/promises')).utimes(usersFile, later, later)
    await new Promise((r) => setTimeout(r, 2_100))
    expect((await via('GET', '/api/session', as('tony@example.com'))).body).toMatchObject({ role: 'editor' })
    expect((await via('GET', '/api/session', as('zane@example.com'))).status).toBe(403)
    expect((await via('GET', '/api/session', as('anyone@staff.example.com'))).body).toMatchObject({ user: 'anyone@staff.example.com', role: 'viewer' })
    expect((await via('GET', '/api/session', as('boss@staff.example.com'))).body).toMatchObject({ role: 'editor' })
    expect((await via('GET', '/api/session', as('gone@staff.example.com'))).status).toBe(403)
  })

  it('经 Tailscale Serve：域名列在 hosts、登录名在名单上才放行；Funnel 公网请求拒绝', async () => {
    const ts = 'mac.tail0000.ts.net'
    const zane = { host: `${ts}:8443`, 'tailscale-user-login': 'Zane@example.com', origin: `https://${ts}:8443` }
    // 域名还没列进 hosts：一律拒绝
    expect((await call('GET', '/api/session', undefined, zane)).status).toBe(403)
    auth = { ...auth, hosts: [ts] }
    expect((await call('GET', '/api/session', undefined, zane)).body).toMatchObject({ user: 'zane@example.com', role: 'editor' })
    const ok = await postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 7 }] }, 'ts1', zane)
    expect(ok.status).toBe(200)
    const tony = { host: ts, 'tailscale-user-login': 'tony@example.com' }
    expect((await call('GET', '/api/session', undefined, tony)).body).toMatchObject({ role: 'viewer' })
    expect((await postOp(2, { kind: 'deleteRows', rows: [0] }, 'ts2', tony)).status).toBe(403)
    // 名单外的 tailnet 成员、Funnel 公网请求、没有登录名的请求
    expect((await call('GET', '/api/master', undefined, { host: ts, 'tailscale-user-login': 'who@example.com' })).status).toBe(403)
    expect((await call('GET', '/api/master', undefined, { ...zane, 'tailscale-funnel-request': '?1' })).status).toBe(403)
    expect((await call('GET', '/', undefined, { host: ts })).status).toBe(403)
    expect(store.getVersion()).toBe(2)
  })

  it('经 Funnel 公网：配了密码才出登录页；输对拿到只读 cookie；换密码后旧 cookie 失效；错太多次先挡住', async () => {
    const ts = 'mac.tail0000.ts.net'
    const pub = { host: `${ts}:8443`, 'tailscale-funnel-request': '?1' }
    const login = (password: string) =>
      call('POST', '/login', `password=${encodeURIComponent(password)}`, {
        ...pub,
        'content-type': 'application/x-www-form-urlencoded',
        'x-pri-client': '',
      })
    auth = { ...auth, hosts: [ts] }
    // 没配密码：和以前一样拒绝
    expect((await call('GET', '/', undefined, pub)).status).toBe(403)
    expect((await login('KVS_test1')).status).toBe(403)

    auth = { ...auth, password: await hashPassword('KVS_test1') }
    const page = await call('GET', '/', undefined, pub)
    expect(page.status).toBe(200)
    expect(page.text).toContain('action="/login"')
    expect((await call('GET', '/api/master', undefined, pub)).status).toBe(401)
    expect((await call('GET', '/robots.txt', undefined, pub)).text).toBe('User-agent: *\nDisallow: /\n')
    // Funnel 请求自带登录名也不认
    expect((await call('GET', '/api/master', undefined, { ...pub, 'tailscale-user-login': 'zane@example.com' })).status).toBe(401)
    // 域名不在 hosts 里：没有登录页
    expect((await call('GET', '/', undefined, { ...pub, host: 'other.tail0000.ts.net' })).status).toBe(403)

    expect((await login('wrong')).status).toBe(401)
    const ok = await login('KVS_test1')
    expect(ok.status).toBe(303)
    const setCookie = String(ok.headers['set-cookie'])
    expect(setCookie).toMatch(/HttpOnly; Secure; SameSite=Lax/)
    const cookie = setCookie.split(';')[0]!
    const me = { ...pub, cookie, origin: `https://${ts}:8443` }
    expect((await call('GET', '/api/session', undefined, me)).body).toMatchObject({ user: '密码登录', role: 'viewer' })
    expect((await call('GET', '/api/master', undefined, me)).status).toBe(200)
    expect((await call('GET', '/login', undefined, me)).status).toBe(303)
    expect((await postOp(1, { kind: 'deleteRows', rows: [0] }, 'pw1', me)).status).toBe(403)
    // 改过签名的 cookie、别的域名带 cookie 都不认
    const forged = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))
    expect((await call('GET', '/api/master', undefined, { ...pub, cookie: forged })).status).toBe(401)
    expect((await call('GET', '/api/master', undefined, { ...me, host: 'other.tail0000.ts.net' })).status).toBe(403)
    // tailnet 里名单上的人照旧按名单（编辑）
    const zane = { host: ts, 'tailscale-user-login': 'zane@example.com' }
    expect((await call('GET', '/api/session', undefined, zane)).body).toMatchObject({ role: 'editor' })

    auth = { ...auth, password: await hashPassword('KVS_test2') }
    expect((await call('GET', '/api/master', undefined, me)).status).toBe(401)
    // 前面错了 1 次，再错 9 次凑满 10 次：之后密码对了也先挡住
    for (let i = 0; i < 9; i++) expect((await login(`x${i}`)).status).toBe(401)
    const locked = await login('KVS_test2')
    expect(locked.status).toBe(429)
    expect(locked.headers['set-cookie']).toBeUndefined()
    expect(store.getVersion()).toBe(1)
  })

  it('本机访问：Host 不是 localhost 拒绝（防 DNS 重绑定）；改动必须带客户端标记', async () => {
    expect((await call('GET', '/api/master', undefined, { host: 'evil.example' })).status).toBe(403)
    const noHeader = await call('POST', '/api/ops', { baseVersion: 1, opId: 'z', op: { kind: 'deleteRows', rows: [0] } }, {
      'x-pri-client': '',
    })
    expect(noHeader.status).toBe(403)
    const crossSite = await postOp(1, { kind: 'deleteRows', rows: [0] }, 'c', { origin: 'https://evil.example' })
    expect(crossSite.status).toBe(403)
    expect(store.getVersion()).toBe(1)
  })

  it('供应商注册表等设置可读写，未知键 404', async () => {
    expect((await call('PUT', '/api/store/vendorRegistry', [{ id: 'cl', display: 'CL', aliases: [] }])).status).toBe(200)
    expect((await call('GET', '/api/store/vendorRegistry')).body).toEqual([{ id: 'cl', display: 'CL', aliases: [] }])
    expect((await call('GET', '/api/store/master')).status).toBe(404)
  })

  it('已下 PO（po-tags.json）：没有文件时为空；有就现读，格式不对的条目跳过；只能读', async () => {
    expect((await call('GET', '/api/po-tags')).body).toEqual({ pos: [] })
    await writeFile(
      join(dir, 'data', 'po-tags.json'),
      JSON.stringify({
        generatedAt: '2026-12-21T10:00:00+00:00',
        since: '2026-11-21',
        pos: [
          { po: '40001', vendor: 'ZTL', vendorName: 'ZTL', date: '2026-12-21', pns: ['1111111-000'], mails: [{ uid: 1 }] },
          { po: '40002', vendor: 'XH', date: '2026-12-21', pns: [] },
          { vendor: 'HC', pns: ['1'] },
          'x',
        ],
      }),
    )
    expect((await call('GET', '/api/po-tags')).body).toEqual({
      generatedAt: '2026-12-21T10:00:00+00:00',
      since: '2026-11-21',
      pos: [{ po: '40001', vendor: 'ZTL', vendorName: 'ZTL', date: '2026-12-21', pns: ['1111111-000'] }],
    })
    await writeFile(join(dir, 'data', 'po-tags.json'), '{ 坏了')
    expect((await call('GET', '/api/po-tags')).body).toEqual({ pos: [] })
    expect((await call('PUT', '/api/po-tags', { pos: [] })).status).toBe(404)
  })

  it('网页：index.html 带服务端标记，资源可取，路径穿越被挡', async () => {
    const html = await call('GET', '/')
    expect(html.text).toContain('<meta name="pri-server" content="1" />')
    expect((await call('GET', '/some/page')).text).toContain('pri-server')
    expect((await call('GET', '/assets/a.js')).text).toBe('console.log(1)')
    expect((await call('GET', '/assets/missing.js')).status).toBe(404)
    expect((await call('GET', '/../data/master.json')).text).not.toContain('"rows"')
    expect((await call('GET', '/%2e%2e/data/master.json')).text).not.toContain('"rows"')
    expect((await call('GET', '/..%2fdata%2fmaster.json')).text).not.toContain('"rows"')
  })

  it('每天第一次改动前、整表替换前各存一份整表快照', async () => {
    await postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 2 }] })
    await postOp(2, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 3 }] })
    let snaps = (await readdir(join(dir, 'data', 'snapshots'))).sort()
    expect(snaps).toHaveLength(1)
    const snap = JSON.parse(await readFile(join(dir, 'data', 'snapshots', snaps[0]!), 'utf8'))
    expect(snap.version).toBe(1)
    expect(snap.master.rows[0].cells[9]).toBe(100)
    await call('POST', '/api/master/import', { master: seedMaster(), file: { name: 'kk2.xlsm', b64: 'BBBB' } })
    snaps = (await readdir(join(dir, 'data', 'snapshots'))).sort()
    expect(snaps).toHaveLength(2)
    expect(snaps.filter((f) => /-v3\.json$/.test(f))).toHaveLength(1)
  })

  it('访问记录：打开网页、登录页、登录、导出按天按入口计数；资源、接口、HEAD 不算；只有编辑能看', async () => {
    const domain = 'quote.example.com'
    const ts = 'mac.tail0000.ts.net'
    auth = { ...auth, hosts: [domain, ts], password: await hashPassword('KVS_test1') }
    const cf = { host: domain, 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9', 'cf-ipcountry': 'US', 'user-agent': 'iPhone Safari/1' }
    const via = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      call(method, path, body, { ...cf, ...headers }, 'tunnel')
    const login = (password: string) =>
      via('POST', '/login', `password=${encodeURIComponent(password)}`, {
        'content-type': 'application/x-www-form-urlencoded',
        'x-pri-client': '',
      })
    // 经公司域名：先看到登录页，输错一次，再输对，打开网页，导出一次
    expect((await via('GET', '/')).text).toContain('action="/login"')
    expect((await via('HEAD', '/')).status).toBe(200)
    expect((await login('wrong')).status).toBe(401)
    const ok = await login('KVS_test1')
    const me = { cookie: String(ok.headers['set-cookie']).split(';')[0]! }
    expect((await via('GET', '/', undefined, me)).text).toContain('pri-server')
    await via('GET', '/assets/a.js', undefined, me)
    await via('GET', '/api/master', undefined, me)
    await via('GET', '/api/session', undefined, me)
    await via('HEAD', '/', undefined, me)
    expect((await via('GET', '/api/master/file', undefined, me)).status).toBe(200)
    // 只读的人看不了访问记录
    expect((await via('GET', '/api/visits', undefined, me)).status).toBe(403)
    // ts.net 内网（Zane 自己的设备）开两次，本机开一次
    const zane = { host: ts, 'tailscale-user-login': 'zane@example.com', 'x-forwarded-for': '100.64.0.5', 'user-agent': 'Mac' }
    await call('GET', '/', undefined, zane)
    await call('GET', '/nego', undefined, zane)
    await call('GET', '/')
    // 被拒的请求不记
    await call('GET', '/', undefined, { host: 'evil.example' })

    const r = await call('GET', '/api/visits?days=7&detail=1')
    expect(r.status).toBe(200)
    const report = r.body as VisitsReport
    expect(report.dates).toHaveLength(7)
    const today = report.dates[0]!
    expect(report.days.map((d) => [d.date, d.entry, d.pages])).toEqual([
      [today, 'ts.net 内网', 2],
      [today, domain, 1],
      [today, '本机', 1],
    ])
    expect(report.days[1]).toMatchObject({ visitors: 1, loginOk: 1, loginFail: 1, loginPage: 1, exports: 1, users: ['密码登录'] })
    expect(report.days[0]).toMatchObject({ visitors: 1, users: ['zane@example.com'] })
    expect(report.events).toHaveLength(8)
    expect(report.events!.find((e) => e.kind === 'page' && e.via === 'cloudflare')).toMatchObject({
      ip: '203.0.113.9',
      country: 'US',
      user: '密码登录',
      ua: 'iPhone Safari/1',
    })
    expect(report.events!.find((e) => e.via === 'tailnet')).toMatchObject({ ip: '100.64.0.5', user: 'zane@example.com' })
    // 写在数据目录 access/YYYY-MM.jsonl
    expect(await readdir(join(dir, 'data', 'access'))).toEqual([`${today.slice(0, 7)}.jsonl`])
  })

  it('改动通过 SSE 推给已打开的网页', async () => {
    const events: VersionEvent[] = []
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
        res.setEncoding('utf8')
        let buf = ''
        res.on('data', (c: string) => {
          buf += c
          for (const m of buf.matchAll(/event: version\ndata: (.+)\n\n/g)) events.push(JSON.parse(m[1]!))
          if (events.length > 0) {
            req.destroy()
            resolve()
          }
          if (buf.includes('event: hello')) {
            buf = buf.replace(/event: hello\ndata: .+\n\n/, '')
            void postOp(1, { kind: 'setCells', cells: [{ row: 0, col: 9, value: 3 }] }, 'sse-op')
          }
        })
      })
      req.on('error', reject)
      req.end()
    })
    expect(events[0]).toEqual({ version: 2, opId: 'sse-op', user: 'local' })
  })
})
