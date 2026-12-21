import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import type { MasterData } from '../engine/master/model'
import type { MasterOp } from '../engine/master/ops'
import {
  CLIENT_HEADER,
  SERVER_STORE_KEYS,
  type ImportMasterRequest,
  type PostOpRequest,
  type ServerSession,
  type ServerStoreKey,
  type AccessKind,
} from '../shared/serverApi'
import type { AccessLog } from './access'
import {
  describeRequest,
  identify,
  identifyByAccess,
  passwordGate,
  PASSWORD_USER,
  type AuthConfig,
  type Caller,
  type Channel,
} from './auth'
import { AccessVerifier } from './cfAccess'
import { loginPage, makeSession, notListedPage, sessionCookie, verifyPassword } from './password'
import { Roster } from './roster'
import type { DataStore } from './store'

export interface HandlerOptions {
  store: DataStore
  auth: () => AuthConfig
  /** 网页版构建产物目录（dist-web）；不给则只提供接口 */
  staticDir?: string
  /** 密码登录 cookie 的签名密钥（数据目录里的 session.key）；不给则每次启动随机生成，重启后要重新输密码 */
  sessionKey?: Buffer
  /** 网页访问记录（打开网页、登录、导出）；不给则不记 */
  accessLog?: AccessLog
  /** Cloudflare Access 凭证核对（测试里换成假的公钥来源）；不给则用真的 Cloudflare 公钥 */
  accessVerifier?: AccessVerifier
  /** 人员名单缓存；不给则新建 */
  roster?: Roster
}

/** 总表 JSON 一千多行约 1–2 MB；导入时连原始 xlsm 的 base64 一起上来 */
const MAX_BODY = 64 * 1024 * 1024
const SSE_PING_MS = 25_000
/** 密码试错：10 分钟内全站最多错 10 次（经 Cloudflare 通道、Funnel 进来的请求都来自 127.0.0.1，分不出是谁） */
const LOGIN_WINDOW_MS = 10 * 60_000
const LOGIN_MAX_FAILURES = 10

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  })
  res.end(data)
}

async function readRaw(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > max) throw new HttpError(413, '请求太大')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const text = await readRaw(req, MAX_BODY)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new HttpError(400, '请求不是合法的 JSON')
  }
}

function sendLogin(res: ServerResponse, status: number, error?: string): void {
  sendPage(res, status, loginPage(error))
}

function sendPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  })
  res.end(html)
}

function isMasterData(v: unknown): v is MasterData {
  const m = v as MasterData | null
  return !!m && Array.isArray(m.rows) && m.rows.every((r) => r && Array.isArray(r.cells))
}

const OP_KINDS = new Set(['setCells', 'deleteRows', 'restoreRows', 'merge', 'addRows', 'replace', 'batch'])

function isOp(v: unknown): v is MasterOp {
  const o = v as { kind?: unknown } | null
  return !!o && typeof o.kind === 'string' && OP_KINDS.has(o.kind)
}

/** 网页入口里加一个标记，前端据此改走服务端接口 */
function injectServerMarker(html: string): string {
  return html.replace('</head>', '  <meta name="pri-server" content="1" />\n  </head>')
}

export function createHandler(opts: HandlerOptions) {
  const { store } = opts
  const sessionKey = opts.sessionKey ?? randomBytes(32)
  const accessVerifier = opts.accessVerifier ?? new AccessVerifier()
  const roster = opts.roster ?? new Roster()
  const sseClients = new Set<ServerResponse>()
  const loginFailures: number[] = []

  store.onVersion((ev) => {
    const msg = `event: version\ndata: ${JSON.stringify(ev)}\n\n`
    for (const res of sseClients) res.write(msg)
  })
  const ping = setInterval(() => {
    for (const res of sseClients) res.write(': ping\n\n')
  }, SSE_PING_MS)
  ping.unref()

  /** 记一次访问（只记 GET 打开网页、登录、导出；HEAD 不记） */
  const record = (req: IncomingMessage, channel: Channel, kind: AccessKind, user: string, path?: string) => {
    if (!opts.accessLog) return
    const info = describeRequest(req, channel)
    opts.accessLog.record({ kind, user, path, ...info })
  }

  const requireEditor = (caller: Caller) => {
    if (caller.role !== 'editor') throw new HttpError(403, '只读账号不能修改总表')
  }

  /** 改动类请求：必须带自定义头（跨站页面带不上），且来源页与本站同源 */
  const requireClientHeader = (req: IncomingMessage) => {
    if (req.headers[CLIENT_HEADER] !== '1') throw new HttpError(403, '缺少客户端标记')
    const origin = req.headers.origin
    if (origin && URL.parse(origin)?.host !== req.headers.host) throw new HttpError(403, '来源不符')
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL, caller: Caller, channel: Channel): Promise<void> {
    const path = url.pathname
    const method = req.method ?? 'GET'
    const source = String(req.headers['x-pri-source'] ?? 'web').slice(0, 32)
    if (method !== 'GET') requireClientHeader(req)

    if (path === '/api/session' && method === 'GET') {
      const body: ServerSession = { user: caller.user, role: caller.role, version: store.getVersion() }
      return sendJson(res, 200, body)
    }
    if (path === '/api/master' && method === 'GET') return sendJson(res, 200, store.snapshot())
    if (path === '/api/master/file' && method === 'GET') {
      // 网页只在导出汇总表时取原件当底版
      record(req, channel, 'export', caller.user)
      return sendJson(res, 200, await store.getMasterFile())
    }
    if (path === '/api/visits' && method === 'GET') {
      requireEditor(caller)
      if (!opts.accessLog) throw new HttpError(404, '没有开访问记录')
      const days = Number(url.searchParams.get('days')) || 14
      return sendJson(res, 200, await opts.accessLog.report(days, url.searchParams.get('detail') === '1'))
    }
    if (path === '/api/ops' && method === 'GET') {
      const since = Number(url.searchParams.get('since'))
      if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'since 参数无效')
      return sendJson(res, 200, store.opsSince(since))
    }
    if (path === '/api/ops' && method === 'POST') {
      requireEditor(caller)
      const body = await readBody<PostOpRequest>(req)
      if (!Number.isInteger(body.baseVersion) || typeof body.opId !== 'string' || !body.opId || !isOp(body.op)) {
        throw new HttpError(400, '操作格式不对')
      }
      if (body.op.kind === 'replace' && !isMasterData(body.op.master)) throw new HttpError(400, '总表格式不对')
      if (body.op.kind === 'addRows' && (typeof body.op.batch !== 'string' || !body.op.batch.trim() || !Array.isArray(body.op.rows)))
        throw new HttpError(400, '预建行缺少询价组名或行')
      const result = await store.applyOp(body.baseVersion, body.opId, body.op, { user: caller.user, source })
      return sendJson(res, result.applied || result.reason === 'unchanged' ? 200 : 409, result)
    }
    if (path === '/api/master/import' && method === 'POST') {
      requireEditor(caller)
      const body = await readBody<ImportMasterRequest>(req)
      if (!isMasterData(body.master) || typeof body.file?.name !== 'string' || typeof body.file?.b64 !== 'string') {
        throw new HttpError(400, '总表格式不对')
      }
      const version = await store.importMaster(body.master, body.file, { user: caller.user, source }, randomUUID())
      return sendJson(res, 200, { version })
    }
    if (path === '/api/po-tags' && method === 'GET') return sendJson(res, 200, await store.getPoTags())
    if (path === '/api/history' && method === 'GET') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500)
      return sendJson(res, 200, await store.history(limit))
    }
    const storeKey = path.match(/^\/api\/store\/([A-Za-z]+)$/)?.[1]
    if (storeKey) {
      if (!(SERVER_STORE_KEYS as readonly string[]).includes(storeKey)) throw new HttpError(404, '没有这个键')
      const key = storeKey as ServerStoreKey
      if (method === 'GET') return sendJson(res, 200, await store.getStore(key))
      if (method === 'PUT') {
        requireEditor(caller)
        await store.setStore(key, await readBody<unknown>(req))
        return sendJson(res, 200, { ok: true })
      }
    }
    if (path === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(`event: hello\ndata: ${JSON.stringify({ version: store.getVersion() })}\n\n`)
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    throw new HttpError(404, '没有这个接口')
  }

  /** GET 出登录页；POST 核对密码，对了发 cookie 回首页 */
  async function login(
    req: IncomingMessage,
    res: ServerResponse,
    cfg: AuthConfig,
    caller: Caller | null,
    channel: Channel,
  ): Promise<void> {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!caller) {
        if (req.method === 'GET') record(req, channel, 'login-page', '', '/login')
        return sendLogin(res, 200)
      }
      res.writeHead(303, { location: '/', 'cache-control': 'no-store' })
      return void res.end()
    }
    if (req.method !== 'POST') throw new HttpError(405, '不支持的请求')
    const password = new URLSearchParams(await readRaw(req, 4096)).get('password') ?? ''
    const now = Date.now()
    while (loginFailures.length > 0 && loginFailures[0] <= now - LOGIN_WINDOW_MS) loginFailures.shift()
    if (loginFailures.length >= LOGIN_MAX_FAILURES) {
      record(req, channel, 'login-fail', '', 'locked')
      return sendLogin(res, 429, '试错次数太多，请 10 分钟后再试')
    }
    // 先按错一次记上，核对对了再撤掉：同时发来的一大批请求也绕不过上限
    loginFailures.push(now)
    if (!(await verifyPassword(password, cfg.password))) {
      record(req, channel, 'login-fail', '')
      return sendLogin(res, 401, '密码不对')
    }
    const mine = loginFailures.indexOf(now)
    if (mine >= 0) loginFailures.splice(mine, 1)
    record(req, channel, 'login-ok', PASSWORD_USER)
    res.writeHead(303, {
      location: '/',
      'set-cookie': sessionCookie(makeSession(sessionKey, cfg.password, now)),
      'cache-control': 'no-store',
    })
    res.end()
  }

  /** 发网页文件；返回发的是不是网页入口 index.html（算一次打开网页） */
  async function serveStatic(res: ServerResponse, url: URL): Promise<boolean> {
    const root = opts.staticDir
    if (!root) throw new HttpError(404, '没有网页文件')
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '')
    let file = join(root, rel)
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep) && file !== root) throw new HttpError(404, '没有这个文件')
    let info = await stat(file).catch(() => null)
    if (!info || info.isDirectory()) {
      // 单页应用：除静态资源外都回到 index.html
      if (rel.startsWith('assets')) throw new HttpError(404, '没有这个文件')
      file = join(root, 'index.html')
      info = await stat(file).catch(() => null)
      if (!info) throw new HttpError(404, '网页还没构建')
    }
    const ext = extname(file)
    let data: Buffer | string = await readFile(file)
    const isIndex = file.endsWith('index.html')
    if (isIndex) data = injectServerMarker(data.toString('utf8'))
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      // private：只让浏览器缓存，Cloudflare 不在边缘缓存（否则没登录的人也能从边缘取到）
      'cache-control': rel.startsWith('assets') ? 'private, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    res.end(data)
    return isIndex
  }

  /** channel：请求从哪个端口进来（主端口 / cloudflared 专用的通道端口），由 main 按监听的端口传入 */
  const handler = async (req: IncomingMessage, res: ServerResponse, channel: Channel = 'direct'): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      // 公网上能打开登录页：不让搜索引擎收录
      if (url.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' })
        return void res.end('User-agent: *\nDisallow: /\n')
      }
      const cfg = opts.auth()
      // Cloudflare Access 邮箱登录优先：验过签、在名单上就按名单的角色；邮箱不在名单上直接拒绝（不再退回密码）
      const viaAccess = await identifyByAccess(req, cfg, channel, accessVerifier, roster)
      if (viaAccess.kind === 'not-listed') {
        if (req.method === 'GET' && !url.pathname.startsWith('/api/')) record(req, channel, 'login-fail', viaAccess.email, 'not-listed')
        if (url.pathname.startsWith('/api/') || req.method !== 'GET') throw new HttpError(403, '这个邮箱还没有开通')
        return sendPage(res, 403, notListedPage(viaAccess.email))
      }
      const caller = viaAccess.kind === 'ok' ? viaAccess.caller : identify(req, cfg, sessionKey, channel)
      const gate = passwordGate(req, cfg, channel)
      if (url.pathname === '/login' && gate) return await login(req, res, cfg, caller, channel)
      if (!caller) {
        if (!gate) throw new HttpError(403, '没有访问权限')
        if (url.pathname.startsWith('/api/')) throw new HttpError(401, '需要先输入密码')
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (req.method === 'GET') record(req, channel, 'login-page', '', url.pathname)
          return sendLogin(res, 200)
        }
        throw new HttpError(401, '需要先输入密码')
      }
      if (url.pathname.startsWith('/api/')) await api(req, res, url, caller, channel)
      else if (req.method === 'GET' || req.method === 'HEAD') {
        if ((await serveStatic(res, url)) && req.method === 'GET') record(req, channel, 'page', caller.user)
      } else throw new HttpError(405, '不支持的请求')
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      const message = err instanceof Error ? err.message : String(err)
      if (status === 500) console.error(err)
      if (!res.headersSent) sendJson(res, status, { error: message })
      else res.end()
    }
  }

  const close = () => {
    clearInterval(ping)
    for (const res of sseClients) res.end()
    sseClients.clear()
  }

  return { handler, close }
}
