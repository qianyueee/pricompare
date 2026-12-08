import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import type { AccessVia, ServerRole } from '../shared/serverApi'
import { ACCESS_JWT_HEADER, normalizeAccess, type AccessSettings, type AccessVerifier } from './cfAccess'
import { checkSession, readCookie, SESSION_COOKIE } from './password'
import { quoteServerRole, type Roster } from './roster'

/**
 * 角色配置（数据目录下 config.json）：
 *   editors / viewers：Tailscale 登录名
 *   localRole：本机直接访问（不经 Cloudflare / Tailscale）时的角色，默认 editor
 *   hosts：对外访问时允许的域名（Cloudflare 通道的域名如 quote.kvstek.com、本机的 xxx.ts.net 名）；不在这里一律拒绝
 *   password：经公网（Cloudflare 通道、Tailscale Funnel）进来、又不在名单上的人输的密码，存哈希（node cli.mjs hash-password 生成）；空 = 不开密码登录
 *   passwordRole：密码登录的角色，默认 viewer
 *   access：Cloudflare Access 邮箱登录 { team: 团队名, aud: [Access 应用的 AUD 标签] }；配了才认 Cf-Access-Jwt-Assertion
 *   usersFile：人员名单文件（三个网页共用，见 roster.ts），按登录邮箱给角色
 */
export interface AuthConfig {
  editors: string[]
  viewers: string[]
  localRole: ServerRole
  hosts: string[]
  password: string
  passwordRole: ServerRole
  access: AccessSettings | null
  usersFile: string
}

export const DEFAULT_AUTH: AuthConfig = {
  editors: [],
  viewers: [],
  localRole: 'editor',
  hosts: [],
  password: '',
  passwordRole: 'viewer',
  access: null,
  usersFile: '',
}

/** 密码登录的人在历史记录里的名字 */
export const PASSWORD_USER = '密码登录'

export interface Caller {
  user: string
  role: ServerRole
}

/**
 * 请求从哪个端口进来：
 *   direct：主端口（本机直接访问、Tailscale Serve / Funnel）；
 *   tunnel：只给 cloudflared 连的通道端口（--tunnel-port）。靠端口而不是请求头分辨，因为请求头谁都能伪造。
 */
export type Channel = 'direct' | 'tunnel'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name]
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? ''
}

function hostName(req: IncomingMessage): string {
  return header(req, 'host').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
}

function byList(cfg: AuthConfig, user: string): Caller | null {
  if (cfg.editors.some((e) => e.toLowerCase() === user)) return { user, role: 'editor' }
  if (cfg.viewers.some((e) => e.toLowerCase() === user)) return { user, role: 'viewer' }
  return null
}

/** 带 Cloudflare 的头：主端口上出现说明 cloudflared 接错了端口，或者是有人经 Funnel 伪造的 */
function viaCloudflare(req: IncomingMessage): boolean {
  return !!(
    header(req, 'cf-access-authenticated-user-email') ||
    header(req, 'cf-ray') ||
    header(req, 'cf-connecting-ip') ||
    header(req, 'cf-access-jwt-assertion')
  )
}

/** 经 Tailscale Serve / Funnel 进来的请求 */
function viaTailscale(req: IncomingMessage): boolean {
  return !!(header(req, 'tailscale-user-login') || header(req, 'tailscale-funnel-request') || hostName(req).endsWith('.ts.net'))
}

const hostListed = (req: IncomingMessage, cfg: AuthConfig) => cfg.hosts.some((h) => h.toLowerCase() === hostName(req))

/** 这个请求可以用密码登录：经 Cloudflare 通道或 Tailscale（含 Funnel）进来、域名在 hosts 里，且配了密码 */
export function passwordGate(req: IncomingMessage, cfg: AuthConfig, channel: Channel = 'direct'): boolean {
  return (
    LOOPBACK.has(req.socket.remoteAddress ?? '') &&
    !!cfg.password &&
    hostListed(req, cfg) &&
    (channel === 'tunnel' || (!viaCloudflare(req) && viaTailscale(req)))
  )
}

function byPassword(req: IncomingMessage, cfg: AuthConfig, sessionKey?: Buffer): Caller | null {
  const token = readCookie(req, SESSION_COOKIE)
  if (sessionKey && token && checkSession(token, sessionKey, cfg.password)) return { user: PASSWORD_USER, role: cfg.passwordRole }
  return null
}

/**
 * 判定来访者。服务只监听 127.0.0.1，外部请求只能经 cloudflared 或 Tailscale 进来：
 * - Cloudflare 通道端口（域名必须在 hosts 里）→ 带有效的密码 cookie 才放行（角色 passwordRole），否则拒绝；
 *   这里不看 Cf-Access-* 头：Cloudflare Access 邮箱登录另由 identifyByAccess 验签后按人员名单判断（http.ts 里先于这里）；
 * - 主端口上带 Cloudflare 的头 → 拒绝（见 viaCloudflare）；
 * - 经 Tailscale（域名必须在 hosts 里）：
 *   - Serve（只在 tailnet 内）：tailscaled 先删掉客户端自带的 Tailscale-* 头，再填上登录名 → 登录名在名单上就按名单给角色；
 *   - Funnel（公网）来的没有登录名，名单外的 tailnet 成员也一样 → 带有效的密码 cookie 才放行（角色 passwordRole），否则拒绝；
 * - 本机直接访问 → localRole（Host 必须是 localhost，挡住 DNS 重绑定）。
 */
export function identify(req: IncomingMessage, cfg: AuthConfig, sessionKey?: Buffer, channel: Channel = 'direct'): Caller | null {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return null
  const host = hostName(req)
  if (channel === 'tunnel') return hostListed(req, cfg) ? byPassword(req, cfg, sessionKey) : null
  if (viaCloudflare(req)) return null
  if (viaTailscale(req)) {
    if (!hostListed(req, cfg)) return null
    const tsLogin = header(req, 'tailscale-user-login').toLowerCase()
    const listed = tsLogin && !header(req, 'tailscale-funnel-request') ? byList(cfg, tsLogin) : null
    return listed ?? byPassword(req, cfg, sessionKey)
  }
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return null
  return { user: 'local', role: cfg.localRole }
}

/**
 * Cloudflare Access 邮箱登录的结果：
 *   none：没配 access、不是通道端口、或者请求没带（有效的）Cloudflare 凭证 → 照旧按密码 cookie 判断；
 *   ok：凭证有效、邮箱在名单上且开了报价页 → 按名单的角色；
 *   not-listed：凭证有效，但邮箱不在名单上（或没开报价页、被停用）→ 拒绝，告诉他找管理员。
 * 只有 cloudflared 连的通道端口认这个头：主端口上带 Cloudflare 头的请求在 identify 里已经一律拒绝。
 */
export type AccessResult = { kind: 'none' } | { kind: 'ok'; caller: Caller } | { kind: 'not-listed'; email: string }

export async function identifyByAccess(
  req: IncomingMessage,
  cfg: AuthConfig,
  channel: Channel,
  verifier: AccessVerifier,
  roster: Roster,
): Promise<AccessResult> {
  const none: AccessResult = { kind: 'none' }
  if (channel !== 'tunnel' || !cfg.access || !LOOPBACK.has(req.socket.remoteAddress ?? '') || !hostListed(req, cfg)) return none
  const token = header(req, ACCESS_JWT_HEADER)
  if (!token) return none
  const email = await verifier.verify(token, cfg.access)
  if (!email) return none
  const user = roster.lookup(cfg.usersFile, email)
  if (!user?.quote) return { kind: 'not-listed', email }
  return { kind: 'ok', caller: { user: email, role: quoteServerRole(user.quote) } }
}

/** 访问记录用：请求从哪个入口进来、访客 IP 等（只用来记录，不用来判权限） */
export function describeRequest(
  req: IncomingMessage,
  channel: Channel = 'direct',
): { via: AccessVia; host: string; ip: string; country: string; ua: string } {
  const via: AccessVia =
    channel === 'tunnel'
      ? 'cloudflare'
      : header(req, 'tailscale-funnel-request')
        ? 'funnel'
        : viaTailscale(req)
          ? 'tailnet'
          : 'local'
  const ip =
    via === 'cloudflare'
      ? header(req, 'cf-connecting-ip')
      : via === 'local'
        ? (req.socket.remoteAddress ?? '')
        : (header(req, 'x-forwarded-for').split(',')[0]?.trim() ?? '')
  return {
    via,
    host: hostName(req),
    ip,
    country: via === 'cloudflare' ? header(req, 'cf-ipcountry') : '',
    ua: header(req, 'user-agent'),
  }
}

export function normalizeAuth(raw: unknown): AuthConfig {
  const o = (raw ?? {}) as Partial<Record<keyof AuthConfig, unknown>>
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return {
    editors: list(o.editors),
    viewers: list(o.viewers),
    localRole: o.localRole === 'viewer' ? 'viewer' : 'editor',
    hosts: list(o.hosts),
    password: typeof o.password === 'string' ? o.password : '',
    passwordRole: o.passwordRole === 'editor' ? 'editor' : 'viewer',
    access: normalizeAccess(o.access),
    usersFile: typeof o.usersFile === 'string' ? o.usersFile.trim().replace(/^~(?=\/)/, homedir()) : '',
  }
}
