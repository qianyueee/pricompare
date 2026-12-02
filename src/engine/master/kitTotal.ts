import { KK_COL, KK_VENDOR_COLS } from '../export/kkLayout'
import { isKitTotalRow, parseKitSpec, type KitMember } from './kitSpec'
import { isDataRow, isPlaceholderRow, withCells, type MasterCell, type MasterData, type MasterRow } from './model'
import { quoteEaFor } from './quoteEa'

/**
 * 套件合计行的价格（见 kitSpec.ts）：同组（B 列相同）里套件各零件的行 × 每套用量，加起来。
 *
 * - 各家供应商列（I–N、AG）：这家把每个零件都报了数字价 → Σ 单价 × 每套用量（保留两位小数）；
 *   只报了一部分 → 写「缺N项」（不是数字，不参与比价和平均）；一个数字价都没有：各零件都写的同一句话（如「无」）就照写，否则空着。
 * - H Quote (each)：每个零件的 H × 每套用量，加起来（Tony 按 H 报价，套件价就是各零件报价之和）；有零件还没有 H → 「缺N项」。
 * - U Quote (EA)：每个零件按 H 和它自己的清洗等级算出的对客价 × 每套用量，加起来（各零件等级不同，不能拿合计的 H 再套一个系数）。
 *   导出时这一格写数值，不写公式。
 * - V 报价单号：用到的零件行都是同一个单号就照抄，否则空着。
 * 其余格（B–G、AD、AE 等）不动。每次总表有改动都重算一遍（ops.ts），合计行永远跟着零件行走。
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

/** 套件一档合计里，某个零件用到的那一行（没有为 null） */
function pickMemberRow(
  memberRows: readonly MasterRow[],
  per: number,
  kitQty: number | null,
  tierIdx: number,
  tiers: readonly number[],
): MasterRow | null {
  if (memberRows.length === 0) return null
  const gset = [...new Set(memberRows.map((r) => qtyOf(r.cells[KK_COL.qty])).filter((q): q is number => q !== null))].sort(
    (a, b) => a - b,
  )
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

/** 合计行要写的格（列号 → 值） */
function totalCells(
  members: readonly KitMember[],
  picked: readonly (MasterRow | null)[],
): Map<number, MasterCell> {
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

  // 各组的零件行（不含合计行、空行），按料号分
  const groups = new Map<string, Map<string, MasterRow[]>>()
  const groupOf = (batch: string): Map<string, MasterRow[]> => {
    let g = groups.get(batch)
    if (g) return g
    g = new Map()
    groups.set(batch, g)
    for (const row of rows) {
      if (batchOf(row) !== batch || isKitTotalRow(row) || !isDataRow(row) || isPlaceholderRow(row)) continue
      const pn = normPn(row.cells[KK_COL.pn])
      if (!pn) continue
      const list = g.get(pn)
      if (list) list.push(row)
      else g.set(pn, [row])
    }
    return g
  }
  // 同一套件（同组 + 同 AE 组成）各档套数，从小到大
  const tiersOf = new Map<string, number[]>()
  const kitKey = (row: MasterRow) => `${batchOf(row)}\u0000${textOf(row.cells[KK_COL.comment2]).replace(/\s+/g, '')}`
  for (const i of kitIdx) {
    const row = rows[i]!
    const q = qtyOf(row.cells[KK_COL.qty])
    if (q === null) continue
    const key = kitKey(row)
    const t = tiersOf.get(key) ?? []
    if (!t.includes(q)) t.push(q)
    tiersOf.set(key, t)
  }
  for (const t of tiersOf.values()) t.sort((a, b) => a - b)

  let next: MasterRow[] | null = null
  let changed = 0
  for (const i of kitIdx) {
    const row = rows[i]!
    const members = parseKitSpec(row.cells[KK_COL.comment2])
    const g = groupOf(batchOf(row))
    const kitQty = qtyOf(row.cells[KK_COL.qty])
    const tiers = tiersOf.get(kitKey(row)) ?? []
    const tierIdx = kitQty === null ? -1 : tiers.indexOf(kitQty)
    const picked = members.map((m) => pickMemberRow(g.get(normPn(m.pn)) ?? [], m.per, kitQty, tierIdx, tiers))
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
