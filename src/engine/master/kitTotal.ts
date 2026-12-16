import { KK_COL, KK_VENDOR_COLS } from '../export/kkLayout'
import { isKitTotalRow, parseKitSpec, type KitMember } from './kitSpec'
import { isDataRow, isPlaceholderRow, withCells, type MasterCell, type MasterData, type MasterRow } from './model'
import { quoteEaFor } from './quoteEa'

/**
 * 套件合计行的价格（见 kitSpec.ts）：同组里套件各零件的行 × 每套用量，加起来。
 *
 * 「同组」= B 列相同；同一封询价拆开的兄弟批次也算（批次名去掉末尾的「（1/3）」「(2/3)」「补充」后相同，
 * 如「20261206 X（1/3）」和「20261206 X（2/3）」、「20261207 Marc」和「20261207 Marc 补充」）：零件先在本批找，本批没有再去兄弟批次找。
 * AE 里标了 [客供] [外购] [不含] 的零件不算进合计，也不算缺项。
 *
 * - 各家供应商列（I–N、AG）：这家把每个零件都报了数字价 → Σ 单价 × 每套用量（保留两位小数）；
 *   只报了一部分 → 写「缺N项」（不是数字，不参与比价和平均）；一个数字价都没有：各零件都写的同一句话（如「无」）就照写，否则空着。
 * - H Quote (each)：每个零件的 H × 每套用量，加起来（Tony 按 H 报价，套件价就是各零件报价之和）；有零件还没有 H → 「缺N项」。
 * - U Quote (EA)：每个零件按 H 和它自己的清洗等级算出的对客价 × 每套用量，加起来（各零件等级不同，不能拿合计的 H 再套一个系数）。
 *   导出时这一格写数值，不写公式。
 * - V 报价单号：用到的零件行都是同一个单号就照抄，否则空着。
 * 其余格（B–G、AD、AE 等）不动。每次总表有改动都重算一遍（ops.ts），合计行永远跟着零件行走。
 *
 * 「缺N项」的格子另有已报小计和缺项原因（kitBreakdown，Zane 2026-12-16 选的「只显示已报小计」）：只在网页上显示（灰字小计 + 悬停明细），
 * 不写进总表、不导出。缺项原因按零件行 AD 里这家的备注归类（价格没优势、外购/客供、做不了、报价单空着），
 * 还有「只报了别的数量档」「写了无」「这一组没询这个零件」等；总成行（套件料号自己那一行）另报的装配/配件费也列出来，不加进合计。
 *
 * 某一档套数用零件的哪一行（零件行的 G 有的写套数、有的写件数 = 套数 × 每套用量）：
 *   1. 每套用量 > 1、零件各档数量和套件各档套数正好一样 → 这个零件的 G 写的是套数，取 G = 套数；
 *   2. 有 G = 套数 × 每套用量 的行 → 取它；3. 有 G = 套数 的行 → 取它；
 *   4. 这个零件只有一行（询价时没写数量）→ 取它；5. 档数和套件一样多 → 按从小到大第几档对第几档；都不行 → 算缺这一项。
 */

/** 料号比较：大写、去掉 _AA 这类版本后缀 */
const normPn = (v: MasterCell | string | undefined): string =>
  String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/^(\d{7}-\d{3})[_\s]+(?:REV\.?\s*)?[A-Z]{1,2}$/, '$1')

const batchOf = (row: MasterRow): string => String(row.cells[KK_COL.name] ?? '').trim()

const FAMILY_SUFFIX = /\s*(?:[（(]\s*\d+\s*[/／]\s*\d+\s*[)）]|补充)\s*$/

/** 兄弟批次的共同名字：去掉末尾的「（1/3）」「(2/3)」「补充」 */
export function batchFamily(batch: string): string {
  let s = batch.trim()
  for (;;) {
    const t = s.replace(FAMILY_SUFFIX, '').trim()
    if (t === s || !t) return s
    s = t
  }
}

const qtyOf = (v: MasterCell | undefined): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v ?? '').trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** 算钱用的数字：大于 0 的数字 */
const priceOf = (v: MasterCell | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null

const round2 = (n: number): number => Math.round(n * 100) / 100

const textOf = (v: MasterCell | undefined): string => (v === null || v === undefined ? '' : String(v).trim())

export const missingText = (n: number): string => `缺${n}项`

/** 7850 → 7,850；1365.04 → 1,365.04 */
export function fmtMoney(n: number): string {
  const r = round2(n)
  const [i, d] = String(Math.abs(r)).split('.')
  return `${r < 0 ? '-' : ''}${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${d ? `.${d}` : ''}`
}

const qtySet = (rows: readonly MasterRow[]): number[] =>
  [...new Set(rows.map((r) => qtyOf(r.cells[KK_COL.qty])).filter((q): q is number => q !== null))].sort((a, b) => a - b)

/** 套件一档合计里，某个零件用到的那一行（没有为 null） */
function pickMemberRow(
  memberRows: readonly MasterRow[],
  per: number,
  kitQty: number | null,
  tierIdx: number,
  tiers: readonly number[],
): MasterRow | null {
  if (memberRows.length === 0) return null
  const gset = qtySet(memberRows)
  const byQty = (q: number) => memberRows.find((r) => qtyOf(r.cells[KK_COL.qty]) === q) ?? null
  if (kitQty !== null) {
    const sameAsTiers = gset.length === tiers.length && gset.every((q, i) => q === tiers[i])
    if (per !== 1 && sameAsTiers) return byQty(kitQty)
    const asParts = byQty(kitQty * per)
    if (asParts) return asParts
    const asKits = byQty(kitQty)
    if (asKits) return asKits
  }
  if (memberRows.length === 1) return memberRows[0]!
  if (tierIdx >= 0 && gset.length === tiers.length) return byQty(gset[tierIdx]!)
  return null
}

/** 一列的合计：all 是每个零件（用到的行的这一格，没找到行为 undefined）和每套用量 */
function sumColumn(items: readonly { v: MasterCell | undefined; per: number }[]): MasterCell {
  let sum = 0
  let missing = 0
  let any = false
  for (const { v, per } of items) {
    const p = priceOf(v)
    if (p === null) {
      missing++
      continue
    }
    any = true
    sum += p * per
  }
  if (any) return missing === 0 ? round2(sum) : missingText(missing)
  // 一个数字价都没有：各零件都写的同一句话（如「无」）就照写
  const texts = items.map(({ v }) => textOf(v))
  if (texts.length > 0 && texts[0] && texts.every((t) => t === texts[0])) return texts[0]
  return null
}

// ---------------------------------------------------------------- 缺项明细

/** 缺的一项 */
export interface KitMissing {
  pn: string
  per: number
  /** 归类后的原因，如「价格没优势」「只报了 1 件档 ¥280」「这一组没询这个零件」 */
  reason: string
  /** 这家在这个零件行 AD 里的原话（去掉了「ZTL:」这样的开头） */
  note?: string
}

/** 「缺N项」那一格的明细 */
export interface KitColumnInfo {
  col: number
  /** ZTL / HC / … / H */
  label: string
  /** 已报的零件合计（单价 × 每套用量） */
  subtotal: number
  /** 报了几项 / 一共几项 */
  quoted: number
  count: number
  missing: KitMissing[]
}

/** 总成行（套件料号自己那一行）另报的价，多半是装配/配件费 */
export interface KitOwnRowPrice {
  col: number
  label: string
  price: number
  note?: string
}

export interface KitRowInfo {
  /** 显示「缺N项」的列（供应商列和 H）的已报小计和缺项原因 */
  cols: KitColumnInfo[]
  /** AE 里标了 [客供] [外购] [不含]、不算进合计的零件 */
  excluded: { pn: string; per: number; tag: string }[]
  /** 总成行另报的价（不加进合计） */
  ownRow: KitOwnRowPrice[]
}

/** 备注里各家的开头（凯维的列叫 SKW，备注里也有写 KW 的） */
const NOTE_PREFIXES: Readonly<Record<string, readonly string[]>> = { SKW: ['SKW', 'KW'] }
const ALL_PREFIXES = [...new Set(KK_VENDOR_COLS.flatMap(({ header }) => NOTE_PREFIXES[header] ?? [header]))]
const SEG_SPLIT = new RegExp(`[;；\\n]\\s*(?=(?:${ALL_PREFIXES.join('|')})(?![A-Za-z]))`)

/** AD 里这一家的备注（「ZTL 20261212:没报，…」→「没报，…」）；没有为 '' */
export function vendorNote(ad: MasterCell | undefined, header: string): string {
  const prefixes = NOTE_PREFIXES[header] ?? [header]
  const re = new RegExp(`^(?:${prefixes.join('|')})(?![A-Za-z])\\s*(?:\\d{8})?\\s*[:：]?\\s*`)
  return textOf(ad)
    .split(SEG_SPLIT)
    .map((s) => s.trim())
    .filter((s) => re.test(s))
    .map((s) => s.replace(re, '').trim())
    .filter(Boolean)
    .join('；')
}

/** 备注 → 没报的原因 */
export function classifyNote(note: string): string {
  if (/优势/.test(note)) return '价格没优势'
  if (/客供|客户提供|外购|采购|标准件|美国购买|买不到/.test(note)) return '外购/客供'
  if (/做不了|无法|不会做|没做过|不报价|不接/.test(note)) return '做不了/不报'
  if (/空着|未报|没报|漏报/.test(note)) return '报价单空着'
  return '见备注'
}

const H_LABEL = 'H'
const colLabel = (col: number): string =>
  col === KK_COL.quoteEach ? H_LABEL : (KK_VENDOR_COLS.find((v) => v.col === col)?.header ?? String(col))

// ---------------------------------------------------------------- 索引和计算

interface IndexedRow {
  row: MasterRow
  batch: string
  family: string
}

/** 总表的零件行索引（按料号），算所有套件共用 */
class KitIndex {
  private byPn = new Map<string, IndexedRow[]>()
  private tiersOf = new Map<string, number[]>()

  constructor(rows: readonly MasterRow[]) {
    for (const row of rows) {
      if (isKitTotalRow(row)) {
        // 同一套件（同组 + 同 AE 组成）各档套数，从小到大
        const q = qtyOf(row.cells[KK_COL.qty])
        if (q === null) continue
        const key = kitKey(row)
        const t = this.tiersOf.get(key) ?? []
        if (!t.includes(q)) t.push(q)
        this.tiersOf.set(key, t)
        continue
      }
      if (!isDataRow(row) || isPlaceholderRow(row)) continue
      const pn = normPn(row.cells[KK_COL.pn])
      if (!pn) continue
      const batch = batchOf(row)
      const it = { row, batch, family: batchFamily(batch) }
      const list = this.byPn.get(pn)
      if (list) list.push(it)
      else this.byPn.set(pn, [it])
    }
    for (const t of this.tiersOf.values()) t.sort((a, b) => a - b)
  }

  /** 这个料号在本批的行；本批没有就取兄弟批次的 */
  groupRows(pn: string, batch: string): MasterRow[] {
    const all = this.byPn.get(normPn(pn)) ?? []
    const own = all.filter((x) => x.batch === batch)
    if (own.length) return own.map((x) => x.row)
    const fam = batchFamily(batch)
    return all.filter((x) => x.family === fam).map((x) => x.row)
  }

  /** 一个合计行：零件、各零件用到的行 */
  resolve(kitRow: MasterRow) {
    const batch = batchOf(kitRow)
    const all = parseKitSpec(kitRow.cells[KK_COL.comment2])
    const members = all.filter((m) => m.tag === undefined)
    const kitQty = qtyOf(kitRow.cells[KK_COL.qty])
    const tiers = this.tiersOf.get(kitKey(kitRow)) ?? []
    const tierIdx = kitQty === null ? -1 : tiers.indexOf(kitQty)
    const memberRows = members.map((m) => this.groupRows(m.pn, batch))
    const picked = members.map((m, i) => pickMemberRow(memberRows[i]!, m.per, kitQty, tierIdx, tiers))
    const kitPn = textOf(kitRow.cells[KK_COL.pn])
    const ownRow = kitPn ? pickMemberRow(this.groupRows(kitPn, batch), 1, kitQty, tierIdx, tiers) : null
    return { all, members, memberRows, picked, ownRow }
  }
}

const kitKey = (row: MasterRow): string => `${batchOf(row)}\u0000${textOf(row.cells[KK_COL.comment2]).replace(/\s+/g, '')}`

/** 合计行要写的格（列号 → 值） */
function totalCells(members: readonly KitMember[], picked: readonly (MasterRow | null)[]): Map<number, MasterCell> {
  const out = new Map<number, MasterCell>()
  for (const { col } of KK_VENDOR_COLS) {
    out.set(col, sumColumn(members.map((m, i) => ({ v: picked[i]?.cells[col], per: m.per }))))
  }
  out.set(KK_COL.quoteEach, sumColumn(members.map((m, i) => ({ v: picked[i]?.cells[KK_COL.quoteEach], per: m.per }))))
  // U：每个零件按自己的清洗等级算对客价，再加起来；有一个算不出就空着
  let usd = 0
  let usdOk = members.length > 0
  members.forEach((m, i) => {
    const r = picked[i]
    const v = r ? quoteEaFor(r.cells).value : null
    if (v === null) usdOk = false
    else usd += v * m.per
  })
  out.set(KK_COL.quoteEa, usdOk ? round2(usd) : null)
  const vs = [...new Set(picked.map((r) => textOf(r?.cells[KK_COL.quoteNo])))]
  out.set(KK_COL.quoteNo, vs.length === 1 && vs[0] ? (picked[0]!.cells[KK_COL.quoteNo] ?? null) : null)
  return out
}

/** 这一家缺这个零件的原因 */
function missingReason(
  m: KitMember,
  col: number,
  label: string,
  picked: MasterRow | null,
  rows: readonly MasterRow[],
): KitMissing {
  const base = { pn: m.pn, per: m.per }
  if (rows.length === 0) return { ...base, reason: '这一组没询这个零件' }
  const isH = col === KK_COL.quoteEach
  if (isH) return { ...base, reason: picked ? '各家都没报' : '没有这一档的行' }
  // 这家报了这个零件别的数量档
  const other = rows
    .filter((r) => r !== picked && priceOf(r.cells[col]) !== null)
    .sort((a, b) => (qtyOf(a.cells[KK_COL.qty]) ?? 0) - (qtyOf(b.cells[KK_COL.qty]) ?? 0))
    .map((r) => `${textOf(r.cells[KK_COL.qty]) || '?'} 件档 ¥${fmtMoney(priceOf(r.cells[col])!)}`)
  if (other.length > 4) other.splice(3, other.length - 3, `等 ${other.length} 档`)
  const noteRow = picked ?? rows.find((r) => vendorNote(r.cells[KK_COL.comment], label)) ?? null
  const note = noteRow ? vendorNote(noteRow.cells[KK_COL.comment], label) : ''
  const withNote = (reason: string): KitMissing => (note ? { ...base, reason, note } : { ...base, reason })
  if (other.length) return withNote(`只报了 ${other.join('、')}`)
  if (!picked) return withNote('没有这一档的行')
  const t = textOf(picked.cells[col])
  if (note) return withNote(classifyNote(note))
  if (t) return { ...base, reason: `写了「${t}」` }
  return { ...base, reason: '没有这家的价，备注里也没写原因' }
}

/**
 * 每个套件合计行的已报小计和缺项原因（网页上显示用，不写进总表）：原表行号 → 明细。
 */
export function kitBreakdown(rows: readonly MasterRow[]): Map<number, KitRowInfo> {
  const out = new Map<number, KitRowInfo>()
  let index: KitIndex | null = null
  rows.forEach((row, i) => {
    if (!isKitTotalRow(row)) return
    index ??= new KitIndex(rows)
    const { all, members, memberRows, picked, ownRow } = index.resolve(row)
    const cols: KitColumnInfo[] = []
    for (const col of [...KK_VENDOR_COLS.map((v) => v.col), KK_COL.quoteEach]) {
      const label = colLabel(col)
      let subtotal = 0
      let quoted = 0
      const missing: KitMissing[] = []
      members.forEach((m, k) => {
        const p = priceOf(picked[k]?.cells[col])
        if (p !== null) {
          subtotal += p * m.per
          quoted++
        } else missing.push(missingReason(m, col, label, picked[k] ?? null, memberRows[k]!))
      })
      // 只有「缺N项」的格子才有明细：这家至少报了一项、又缺了几项
      if (quoted === 0 || missing.length === 0) continue
      cols.push({ col, label, subtotal: round2(subtotal), quoted, count: members.length, missing })
    }
    const own: KitOwnRowPrice[] = []
    if (ownRow) {
      for (const { col, header } of KK_VENDOR_COLS) {
        const p = priceOf(ownRow.cells[col])
        if (p === null) continue
        const note = vendorNote(ownRow.cells[KK_COL.comment], header)
        own.push(note ? { col, label: header, price: p, note } : { col, label: header, price: p })
      }
    }
    out.set(i, {
      cols,
      excluded: all.filter((m) => m.tag !== undefined).map((m) => ({ pn: m.pn, per: m.per, tag: m.tag! })),
      ownRow: own,
    })
  })
  return out
}

/** 悬停提示里一格的明细（col = 这一格的列；不是供应商列或 H 时只给「不含」「总成行」两段） */
export function kitCellTip(info: KitRowInfo | undefined, col: number): string {
  if (!info) return ''
  const lines: string[] = []
  const c = info.cols.find((x) => x.col === col)
  if (c) {
    lines.push(`${c.label} 已报 ${c.quoted}/${c.count} 项，小计 ${fmtMoney(c.subtotal)}（缺的 ${c.missing.length} 项不在里面）`)
    for (const m of c.missing) {
      const note = m.note && m.note.length > 60 ? `${m.note.slice(0, 60)}…` : m.note
      lines.push(`· 缺 ${m.pn}${m.per !== 1 ? `×${m.per}` : ''}：${m.reason}${note ? `（原话：${note}）` : ''}`)
    }
  }
  if (info.excluded.length) lines.push(`不含：${info.excluded.map((x) => `${x.pn}（${x.tag}）`).join('、')}`)
  const own = col === KK_COL.quoteEach ? info.ownRow : info.ownRow.filter((o) => o.col === col)
  for (const o of own) lines.push(`总成行另报 ${o.label} ¥${fmtMoney(o.price)}，没加进合计${o.note ? `（${o.note}）` : ''}`)
  return lines.join('\n')
}

/** 合计行现在的值和要写的值一样就不动（数字按两位小数比） */
function sameCell(a: MasterCell | undefined, b: MasterCell): boolean {
  const x = a ?? null
  if (x === b) return true
  return typeof x === 'number' && typeof b === 'number' && Math.abs(x - b) < 0.005
}

/**
 * 重算总表里所有套件合计行。返回新总表（没有要改的格时原样返回同一个对象）和改了几格。
 */
export function refreshKitTotals(master: MasterData): { master: MasterData; changed: number } {
  const rows = master.rows
  const kitIdx: number[] = []
  for (let i = 0; i < rows.length; i++) if (isKitTotalRow(rows[i]!)) kitIdx.push(i)
  if (kitIdx.length === 0) return { master, changed: 0 }

  const index = new KitIndex(rows)
  let next: MasterRow[] | null = null
  let changed = 0
  for (const i of kitIdx) {
    const row = rows[i]!
    const { members, picked } = index.resolve(row)
    const want = totalCells(members, picked)
    let cells: MasterCell[] | null = null
    for (const [col, v] of want) {
      if (sameCell(row.cells[col], v)) continue
      cells ??= [...row.cells]
      cells[col] = v
      changed++
    }
    if (cells) {
      next ??= [...rows]
      next[i] = withCells(row, cells)
    }
  }
  return next ? { master: { ...master, rows: next }, changed } : { master, changed: 0 }
}
