// 人员名单：报价页（pricompare）、PO 跟单页（po-tracker）、工具页（pdf-locator）共用一个 JSON 文件，
// 一个人一行，按登录邮箱给每个网页的权限。改文件几秒内生效，不用重启。
//
// {
//   "users": [
//     { "email": "tony@example.com", "name": "Tony", "quote": "viewer", "po": "viewer", "tools": false },
//     { "email": "zane@example.com", "name": "Zane", "quote": "admin",  "po": "editor", "tools": true }
//   ]
// }
//
// quote：admin（管理员）/ editor（可改总表）/ viewer（只看）/ 空 = 不开；po：editor / viewer / 空；tools：true / false。
// disabled: true 的人一律拒绝（离职、暂停时用，不必删行）。
// email 写成 "*@kvstek.com" = 这个后缀下没单独列出的人都按这一行（单独列出的人以自己那行为准）。
import { readFileSync, statSync } from 'node:fs'
import type { ServerRole } from '../shared/serverApi'

export type QuoteRole = 'admin' | 'editor' | 'viewer'

export interface RosterUser {
  email: string
  name: string
  quote: QuoteRole | null
}

const QUOTE_ROLES = new Set<QuoteRole>(['admin', 'editor', 'viewer'])

export function parseRoster(raw: unknown): Map<string, RosterUser> {
  const out = new Map<string, RosterUser>()
  const users = (raw as { users?: unknown } | null)?.users
  if (!Array.isArray(users)) return out
  for (const u of users) {
    const o = (u ?? {}) as Record<string, unknown>
    const email = typeof o.email === 'string' ? o.email.trim().toLowerCase() : ''
    if (!email.includes('@') || email.indexOf('*') > 0 || (email.startsWith('*') && !email.startsWith('*@'))) continue
    if (o.disabled === true) {
      // 停用的人记成没有任何权限：不会再落到「*@后缀」那一行上
      out.set(email, { email, name: '', quote: null })
      continue
    }
    const quote = typeof o.quote === 'string' && QUOTE_ROLES.has(o.quote as QuoteRole) ? (o.quote as QuoteRole) : null
    out.set(email, { email, name: typeof o.name === 'string' ? o.name.trim() : '', quote })
  }
  return out
}

/** 先找这个邮箱自己那一行，没有再找「*@后缀」那一行 */
export function findUser(users: Map<string, RosterUser>, email: string): RosterUser | null {
  const e = email.trim().toLowerCase()
  const own = users.get(e)
  if (own) return own
  const at = e.lastIndexOf('@')
  const dflt = at > 0 ? users.get(`*${e.slice(at)}`) : undefined
  return dflt ? { ...dflt, email: e } : null
}

/** 报价页的服务端角色：管理员和编辑都能改总表；管理员另外能看访问记录（见 http.ts requireEditor） */
export function quoteServerRole(role: QuoteRole): ServerRole {
  return role === 'viewer' ? 'viewer' : 'editor'
}

/** 按文件修改时间缓存；文件读坏了沿用上一次的名单，并打一行错误 */
export class Roster {
  private users = new Map<string, RosterUser>()
  private path = ''
  private mtime = -1
  private checkedAt = 0

  constructor(private readonly now: () => number = Date.now) {}

  lookup(path: string, email: string): RosterUser | null {
    if (!path) return null
    if (path !== this.path || this.now() - this.checkedAt >= 2_000) this.reload(path)
    return findUser(this.users, email)
  }

  private reload(path: string): void {
    this.checkedAt = this.now()
    try {
      const m = statSync(path).mtimeMs
      if (path === this.path && m === this.mtime) return
      this.users = parseRoster(JSON.parse(readFileSync(path, 'utf8')))
      this.path = path
      this.mtime = m
    } catch (err) {
      if (path !== this.path) {
        // 换了文件但新文件读不了：不能沿用旧文件的名单
        this.users = new Map()
        this.path = path
        this.mtime = -1
      }
      console.error(`读取人员名单 ${path} 失败${this.users.size ? '，沿用上次的名单' : ''}：`, err)
    }
  }
}
