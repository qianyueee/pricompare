import { isDataRow, type MasterCell, type MasterRow } from '@engine/index'

/**
 * Consolidated 视图（Zane 2026-12-02）：Tony 的 Consolidated PO 表（新到的 KLA PO 汇总，如 Consolidated_PO20261128KK）
 * 作为总表里的一组行存进来，组名以「Consolidated」开头，格式和别的询价组一样（P/N、Rev、描述、数量、规格，
 * 表里已有的凯维价填在 K 列 SKW）。
 *
 * 批次下拉在「全部批次」下面列出这些组；选中后只看这张表里的零件：
 * 每个零件先是 Consolidated 组自己的行（黄底），后面跟着同一 P/N 在各批询价里的行（新的在前）。
 */

/** 批次下拉里 Consolidated 视图的值前缀（和普通批次名区分开） */
export const CONS_PREFIX = 'cons:'

/** 组名是 Consolidated 表（不分大小写，Consolidated 后面可接空格、下划线或直接接字） */
export function isConsolidatedBatch(batch: string): boolean {
  return /^consolidated/i.test(batch.trim())
}

export function consFilterValue(batch: string): string {
  return `${CONS_PREFIX}${batch}`
}

/** 下拉的值是 Consolidated 视图时返回组名，否则 null */
export function consBatchOf(filter: string): string | null {
  return filter.startsWith(CONS_PREFIX) ? filter.slice(CONS_PREFIX.length) : null
}

/** 给人看的筛选名：Consolidated 视图显示组名本身 */
export function filterLabel(filter: string): string {
  return consBatchOf(filter) ?? filter
}

/** 比料号时去掉版本后缀（1321640-000_AB、1330723-000 AA 都算 1321640-000、1330723-000），和预建行同一规则 */
export function normPn(v: MasterCell | undefined): string {
  return String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/^(\d{7}-\d{3})[_\s]+(?:REV\.?\s*)?[A-Z]{1,2}$/, '$1')
}

export interface ViewItem {
  row: MasterRow
  index: number
}

export interface ConsolidatedView {
  items: ViewItem[]
  /** Consolidated 组自己的行（原表行号），视图里标黄 */
  poRows: ReadonlySet<number>
  /** 表里不同 P/N 的个数（没有 P/N 的行各算一个） */
  parts: number
  /** 其中在别的批次里有询价行的零件数 */
  quoted: number
}

/**
 * 按 Consolidated 组排出视图：按组里的行序走，每个零件先放组里这个 P/N 的全部行，再放别的批次里同 P/N 的行
 * （原表靠下 = 较新的在前）。keep 是搜索条件：不满足的行不显示（组里的行和询价行一样按格子内容筛）。
 */
export function consolidatedView(
  rows: readonly MasterRow[],
  batch: string,
  keep: (row: MasterRow) => boolean = () => true,
): ConsolidatedView {
  const name = batch.trim()
  const own: number[] = []
  const others = new Map<string, number[]>()
  rows.forEach((row, i) => {
    if (!isDataRow(row)) return
    if (String(row.cells[1] ?? '').trim() === name) own.push(i)
  })
  const pns = new Set(own.map((i) => normPn(rows[i]!.cells[3])).filter(Boolean))
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (!isDataRow(row) || String(row.cells[1] ?? '').trim() === name) continue
    const pn = normPn(row.cells[3])
    if (!pn || !pns.has(pn)) continue
    const list = others.get(pn)
    if (list) list.push(i)
    else others.set(pn, [i])
  }
  const items: ViewItem[] = []
  const done = new Set<string>()
  const push = (i: number) => {
    const row = rows[i]!
    if (keep(row)) items.push({ row, index: i })
  }
  let parts = 0
  for (const i of own) {
    const pn = normPn(rows[i]!.cells[3])
    if (!pn) {
      parts += 1
      push(i)
      continue
    }
    if (done.has(pn)) continue
    done.add(pn)
    parts += 1
    for (const j of own) if (normPn(rows[j]!.cells[3]) === pn) push(j)
    for (const j of others.get(pn) ?? []) push(j)
  }
  return { items, poRows: new Set(own), parts, quoted: others.size }
}
