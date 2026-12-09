// Cloudflare Access 的登录凭证核对：Cloudflare 登录（邮箱验证码）成功后，每个请求都带 Cf-Access-Jwt-Assertion 头，
// 里面是 Cloudflare 签名的 JWT（RS256）。这里用团队公钥验签，再核对签发方、AUD、有效期，拿到登录邮箱。
// 公钥在 https://<团队>.cloudflareaccess.com/cdn-cgi/access/certs，大约 6 周轮换一次：缓存 1 小时，遇到不认识的 kid 再取（至多每分钟一次）。
import { createPublicKey, verify as verifySig, type JsonWebKey, type KeyObject } from 'node:crypto'

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion'

/** config.json 里的 access：team = 团队名（kvs 或 kvs.cloudflareaccess.com），aud = Access 应用的 AUD 标签（可多个） */
export interface AccessSettings {
  team: string
  aud: string[]
}

export type FetchCerts = (url: string) => Promise<unknown>

const CERTS_TTL_MS = 60 * 60_000
const REFETCH_MIN_MS = 60_000
/** 两边时钟允许差一分钟 */
const CLOCK_SKEW_S = 60

/** 团队名写成 kvs、kvs.cloudflareaccess.com、https://kvs.cloudflareaccess.com/ 都认，统一成域名 */
export function teamDomain(team: string): string {
  const t = team
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
  if (!t) return ''
  return t.includes('.') ? t : `${t}.cloudflareaccess.com`
}

export function normalizeAccess(raw: unknown): AccessSettings | null {
  const o = (raw ?? {}) as { team?: unknown; aud?: unknown }
  const team = typeof o.team === 'string' ? teamDomain(o.team) : ''
  const aud = (Array.isArray(o.aud) ? o.aud : [o.aud]).filter((x): x is string => typeof x === 'string' && !!x.trim())
  if (!team || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(team) || aud.length === 0) return null
  return { team, aud: aud.map((a) => a.trim()) }
}

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const defaultFetch: FetchCerts = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`取 Cloudflare 公钥失败：HTTP ${res.status}`)
  return res.json()
}

interface KeySet {
  keys: Map<string, KeyObject>
  fetchedAt: number
}

export class AccessVerifier {
  private readonly sets = new Map<string, KeySet>()
  private readonly lastTry = new Map<string, number>()
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(
    private readonly fetchCerts: FetchCerts = defaultFetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(team: string): Promise<void> {
    const running = this.inflight.get(team)
    if (running) return running
    const job = (async () => {
      this.lastTry.set(team, this.now())
      const body = (await this.fetchCerts(`https://${team}/cdn-cgi/access/certs`)) as { keys?: unknown }
      const keys = new Map<string, KeyObject>()
      for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
        const k = jwk as JsonWebKey & { kid?: unknown }
        if (typeof k.kid !== 'string' || k.kty !== 'RSA') continue
        try {
          keys.set(k.kid, createPublicKey({ key: k, format: 'jwk' }))
        } catch {
          // 坏的一把钥匙跳过，不影响其它
        }
      }
      if (keys.size === 0) throw new Error('Cloudflare 公钥列表是空的')
      this.sets.set(team, { keys, fetchedAt: this.now() })
    })().finally(() => this.inflight.delete(team))
    this.inflight.set(team, job)
    return job
  }

  private async keyFor(team: string, kid: string): Promise<KeyObject | null> {
    const set = this.sets.get(team)
    const fresh = set && this.now() - set.fetchedAt < CERTS_TTL_MS
    if (fresh && set.keys.has(kid)) return set.keys.get(kid) ?? null
    // 过期了，或者没见过这个 kid（Cloudflare 轮换了钥匙）：重取，但别让伪造的 kid 把我们变成刷 Cloudflare 的工具
    const last = this.lastTry.get(team) ?? 0
    if (!fresh || this.now() - last >= REFETCH_MIN_MS) {
      try {
        await this.refresh(team)
      } catch (err) {
        console.error(`Cloudflare Access 公钥更新失败（${team}）：`, err)
      }
    }
    return this.sets.get(team)?.keys.get(kid) ?? null
  }

  /** 核对通过返回登录邮箱（小写），否则 null */
  async verify(token: string, settings: AccessSettings): Promise<string | null> {
    const parts = token.split('.')
    if (parts.length !== 3 || token.length > 16_384) return null
    const [h, p, s] = parts
    const header = b64urlJson(h)
    const payload = b64urlJson(p)
    if (!header || !payload || header.alg !== 'RS256' || typeof header.kid !== 'string') return null
    const key = await this.keyFor(settings.team, header.kid)
    if (!key) return null
    const ok = verifySig('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))
    if (!ok) return null

    const nowS = Math.floor(this.now() / 1000)
    if (payload.iss !== `https://${settings.team}`) return null
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (!aud.some((a) => typeof a === 'string' && settings.aud.includes(a))) return null
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_S < nowS) return null
    if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_S > nowS) return null
    if (typeof payload.email !== 'string' || !payload.email.includes('@')) return null
    return payload.email.trim().toLowerCase()
  }
}
