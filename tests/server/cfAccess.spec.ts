import { describe, expect, it } from 'vitest'
import { AccessVerifier, normalizeAccess, teamDomain } from '../../src/server/cfAccess'
import { AUD, TEAM, certs, makeJwt, makeKey } from './accessJwt'

const k1 = makeKey('kid-1')
const k2 = makeKey('kid-2')
const settings = { team: TEAM, aud: [AUD] }

function verifierWith(get: () => unknown, now?: () => number) {
  const urls: string[] = []
  const v = new AccessVerifier(async (url) => {
    urls.push(url)
    return get()
  }, now)
  return { v, urls }
}

describe('Cloudflare Access 凭证核对', () => {
  it('团队名几种写法都认；缺 team 或 aud 不算配置', () => {
    expect(teamDomain('kvs')).toBe('kvs.cloudflareaccess.com')
    expect(teamDomain('https://KVS.cloudflareaccess.com/')).toBe('kvs.cloudflareaccess.com')
    expect(normalizeAccess({ team: 'kvs', aud: 'x' })).toEqual({ team: 'kvs.cloudflareaccess.com', aud: ['x'] })
    expect(normalizeAccess({ team: 'kvs', aud: [] })).toBeNull()
    expect(normalizeAccess({ aud: ['x'] })).toBeNull()
    expect(normalizeAccess(undefined)).toBeNull()
  })

  it('签名、签发方、AUD、有效期都对才给邮箱（转小写）', async () => {
    const { v, urls } = verifierWith(() => certs(k1))
    expect(await v.verify(makeJwt(k1, { email: 'Tony@Example.com' }), settings)).toBe('tony@example.com')
    expect(urls).toEqual([`https://${TEAM}/cdn-cgi/access/certs`])
    const now = Math.floor(Date.now() / 1000)
    expect(await v.verify(makeJwt(k1, { aud: ['other'] }), settings)).toBeNull()
    expect(await v.verify(makeJwt(k1, { iss: 'https://evil.cloudflareaccess.com' }), settings)).toBeNull()
    expect(await v.verify(makeJwt(k1, { exp: now - 120 }), settings)).toBeNull()
    expect(await v.verify(makeJwt(k1, { nbf: now + 600 }), settings)).toBeNull()
    expect(await v.verify(makeJwt(k1, { email: undefined, common_name: 'svc' }), settings)).toBeNull()
    expect(await v.verify(makeJwt(k1, {}, { alg: 'none' }), settings)).toBeNull()
    expect(await v.verify('a.b', settings)).toBeNull()
    // aud 写成字符串也认
    expect(await v.verify(makeJwt(k1, { aud: AUD }), settings)).toBe('tony@example.com')
  })

  it('换了钥匙签的、或者改过内容的都不认', async () => {
    const { v } = verifierWith(() => certs(k1))
    const forged = makeJwt({ ...k2, kid: 'kid-1' })
    expect(await v.verify(forged, settings)).toBeNull()
    const good = makeJwt(k1).split('.')
    const payload = JSON.parse(Buffer.from(good[1]!, 'base64url').toString())
    const tampered = Buffer.from(JSON.stringify({ ...payload, email: 'zane@example.com' })).toString('base64url')
    expect(await v.verify(`${good[0]}.${tampered}.${good[2]}`, settings)).toBeNull()
  })

  it('Cloudflare 轮换钥匙：遇到新 kid 重取一次；乱造的 kid 一分钟内不重复去取', async () => {
    let t = 1_000_000
    let served = certs(k1)
    const { v, urls } = verifierWith(() => served, () => t)
    // 时间是假的，JWT 的有效期按假时间造
    const at = (key: typeof k1, extra = {}) => makeJwt(key, { iat: t / 1000, nbf: t / 1000, exp: t / 1000 + 3600, ...extra })
    expect(await v.verify(at(k1), settings)).toBe('tony@example.com')
    served = certs(k1, k2)
    t += 61_000
    expect(await v.verify(at(k2), settings)).toBe('tony@example.com')
    expect(urls).toHaveLength(2)
    expect(await v.verify(at(makeKey('kid-x')), settings)).toBeNull()
    expect(await v.verify(at(makeKey('kid-y')), settings)).toBeNull()
    expect(urls).toHaveLength(2)
    // 缓存过了一小时就重取
    t += 3_600_000
    expect(await v.verify(at(k1), settings)).toBe('tony@example.com')
    expect(urls).toHaveLength(3)
  })

  it('取公钥失败时不放行，也不抛错', async () => {
    const v = new AccessVerifier(async () => {
      throw new Error('offline')
    })
    const err = console.error
    console.error = () => {}
    try {
      expect(await v.verify(makeJwt(k1), settings)).toBeNull()
    } finally {
      console.error = err
    }
  })
})
