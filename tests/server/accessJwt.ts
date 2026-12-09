// 测试用：自己造一套 Cloudflare Access 的签名钥匙和 JWT
import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

export const TEAM = 'kvs-test.cloudflareaccess.com'
export const AUD = 'aud-quote-0123456789abcdef'

export interface TestKey {
  kid: string
  privateKey: KeyObject
  jwk: Record<string, unknown>
}

export function makeKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return {
    kid,
    privateKey: createPrivateKey(privateKey.export({ format: 'pem', type: 'pkcs8' })),
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' },
  }
}

export function certs(...keys: TestKey[]) {
  return { keys: keys.map((k) => k.jwk), public_cert: {}, public_certs: [] }
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

export function makeJwt(key: TestKey, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000)
  const h = b64({ alg: 'RS256', kid: key.kid, ...header })
  const p = b64({
    aud: [AUD],
    email: 'tony@example.com',
    exp: now + 3600,
    iat: now,
    nbf: now,
    iss: `https://${TEAM}`,
    type: 'app',
    sub: 'abc',
    ...claims,
  })
  const s = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url')
  return `${h}.${p}.${s}`
}
