import { KK_COL, KK_VENDOR_SLOT_HEADERS, isDataRow, isKitTotalRow, parseKitSpec, type MasterCell, type MasterRow } from '@engine/index'
import type { PoTagEntry } from '@shared/serverApi'
import { consTableOf, normPn } from './consolidated'

/**
 * 批次后面标已下的 PO 号（Zane 2026-12-21）：
 * 「在询价系统批次后面加上这个批次下的 PO 号，比如这个批次下给 ztl 那就是 20261111 xxx POXXXXX ZTL；
 *   如果是拆分下单就是在不同零件前分别写，以零件号为基准」。
 *
 * PO 和它的料号来自 zill@ 里确实发给供应商的 PO 信（Mac 上 po_tags.py 整理成 po-tags.json，近一个月）。
 * 这里按料号对回询价批次：
 *   1. 总表里有这个料号的询价批次（Consolidated 表的行不算），批次名开头的日期不晚于下单那天
 *      （之后才询的不是这张单的来历；批次名没有日期的也算，排在最后）；
 *   2. 先挑这家供应商在这一批报了价的（PO 的价就是照这一批的报价下的），再挑最新的一批；
 *   3. 这一批里这个料号的每一行都标上；料号是套件（KIT 合计行的 P/N），套件的各零件行也标上。
 * 只改显示：总表、导出、复制都不动。
 */

export interface PoTag {
  po: string
  vendor: string
  /** 下单（第一封发单信）那天 */
  date: string
}

export interface PoTagIndex {
  /** 原表行号 → 这一行的 PO（按下单日期、PO 号排） */
  byRow: ReadonlyMap<number, readonly PoTag[]>
  /** 批次名 → 这一批各行 PO 的并集 */
  byBatch: ReadonlyMap<string, readonly PoTag[]>
  /** 对不上批次的料号（总表里没有，或只在下单之后的批次里） */
  unmatched: { po: string; vendor: string; pn: string }[]
}

export const EMPTY_PO_TAGS: PoTagIndex = { byRow: new Map(), byBatch: new Map(), unmatched: [] }

/** 供应商 → 汇总表里它那一列（I–N） */
const VENDOR_COL = new Map<string, number>(
  KK_VENDOR_SLOT_HEADERS.map((h, i) => [h.toUpperCase(), KK_COL.vendorSlotStart + i] as const),
)

/** 批次名开头的日期（20261211 Natalie → 2026-12-11）；没有就空 */
export function batchDate(batch: string): string {
  const m = batch.trim().match(/^(20\d{2})(\d{2})(\d{2})(?!\d)/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : ''
}

const batchOf = (row: MasterRow): string => String(row.cells[KK_COL.name] ?? '').trim()

/** 报了数字价（大于 0） */
function priced(v: MasterCell | undefined): boolean {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n > 0
}

export function poTagLabel(t: PoTag): string {
  return `PO${t.po} ${t.vendor}`
}

/** 几张 PO 连起来：PO44616 ZTL / PO44617 XH */
export function poTagsText(tags: readonly PoTag[] | undefined): string {
  return (tags ?? []).map(poTagLabel).join(' / ')
}

const tagKey = (t: PoTag) => `${t.po}|${t.vendor}`
const byDate = (a: PoTag, b: PoTag) => a.date.localeCompare(b.date) || a.po.localeCompare(b.po) || a.vendor.localeCompare(b.vendor)

interface Group {
  batch: string
  date: string
  rows: number[]
  priced: boolean
}

export function buildPoTagIndex(rows: readonly MasterRow[], entries: readonly PoTagEntry[]): PoTagIndex {
  if (entries.length === 0) return EMPTY_PO_TAGS
  // 料号 → 有它的询价行（原表行号）
  const byPn = new Map<string, number[]>()
  rows.forEach((row, i) => {
    if (!isDataRow(row) || consTableOf(row) !== null) return
    const pn = normPn(row.cells[KK_COL.pn])
    if (!pn || !batchOf(row)) return
    const list = byPn.get(pn)
    if (list) list.push(i)
    else byPn.set(pn, [i])
  })

  const tags = new Map<number, Map<string, PoTag>>()
  const add = (i: number, t: PoTag) => {
    let m = tags.get(i)
    if (!m) tags.set(i, (m = new Map()))
    m.set(tagKey(t), t)
  }
  const unmatched: PoTagIndex['unmatched'] = []

  for (const e of entries) {
    const tag: PoTag = { po: e.po, vendor: e.vendor, date: e.date }
    const col = VENDOR_COL.get(e.vendor.toUpperCase())
    for (const raw of e.pns) {
      const pn = normPn(raw)
      const groups = new Map<string, Group>()
      for (const i of byPn.get(pn) ?? []) {
        const row = rows[i]!
        const batch = batchOf(row)
        const date = batchDate(batch)
        if (date && e.date && date > e.date) continue // 下单之后才询的
        let g = groups.get(batch)
        if (!g) groups.set(batch, (g = { batch, date, rows: [], priced: false }))
        g.rows.push(i)
        if (col !== undefined && priced(row.cells[col])) g.priced = true
      }
      let best: Group | null = null
      for (const g of groups.values()) {
        if (
          !best ||
          (g.priced && !best.priced) ||
          (g.priced === best.priced && (g.date > best.date || (g.date === best.date && g.rows.at(-1)! > best.rows.at(-1)!)))
        )
          best = g
      }
      if (!best) {
        unmatched.push({ po: e.po, vendor: e.vendor, pn })
        continue
      }
      for (const i of best.rows) add(i, tag)
      // 套件：KIT 合计行的各零件，同一批里的行也标上
      const members = new Set<string>()
      for (const i of best.rows) {
        if (isKitTotalRow(rows[i]!)) for (const m of parseKitSpec(rows[i]!.cells[KK_COL.comment2])) members.add(normPn(m.pn))
      }
      if (members.size > 0) {
        for (const m of members) for (const i of byPn.get(m) ?? []) if (batchOf(rows[i]!) === best.batch) add(i, tag)
      }
    }
  }

  const byRow = new Map<number, PoTag[]>()
  const batchTags = new Map<string, Map<string, PoTag>>()
  for (const [i, m] of tags) {
    const list = [...m.values()].sort(byDate)
    byRow.set(i, list)
    const b = batchOf(rows[i]!)
    let bm = batchTags.get(b)
    if (!bm) batchTags.set(b, (bm = new Map()))
    for (const t of list) bm.set(tagKey(t), t)
  }
  const byBatch = new Map<string, PoTag[]>()
  for (const [b, m] of batchTags) byBatch.set(b, [...m.values()].sort(byDate))
  return { byRow, byBatch, unmatched }
}
