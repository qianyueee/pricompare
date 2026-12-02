import { isDataRow, withCells, type MasterCell, type MasterRow } from '@engine/index'

/**
 * Consolidated 视图（Zane 2026-12-02）：Tony 的 Consolidated PO 表（新到的 KLA PO 汇总，如 Consolidated_PO20261128KK）
 * 逐行存进总表，格式和别的询价行一样（P/N、Rev、描述、数量、规格，表里已有的凯维价填在 K 列 SKW）。
 * 批次（B 列）写各自的 PO 号（Zane：「这页询价批次就按照po号就ok」），AE 列 Comment 2 写来自哪张表
 * （以「Consolidated」开头，如 Consolidated PO20261128KK），靠它认出这些行。
 * 早先整张表用一个组名（B 列以 Consolidated 开头）的写法也认。
 *
 * 批次下拉在「全部批次」下面列出这些表；选中后只看这张表里的零件，按表里的顺序（也就是 PO 顺序）：
 * 每一行（黄底）后面跟着这个 P/N 在各批询价里的行（新的在前；同一 P/N 只在第一次出现时跟一次）。
 * 这些询价行在视图里批次列也显示 PO 号（Zane：「已经有询价的 在consolidated的页面都显示po号批次」），
 * 只改显示：总表里还是原来的询价批次（鼠标提示里有，双击照样打开那一批，编辑时也是原值）。
 */

/** 记来自哪张 Consolidated 表的列：AE Comment 2 */
export const CONS_SOURCE_COL = 30

/** 批次下拉里 Consolidated 视图的值前缀（和普通批次名区分开） */
export const CONS_PREFIX = 'cons:'

/** 组名是 Consolidated 表（不分大小写，Consolidated 后面可接空格、下划线或直接接字） */
export function isConsolidatedBatch(batch: string): boolean {
  return /^consolidated/i.test(batch.trim())
}

/** 这一行来自哪张 Consolidated 表（B 列或 AE 列以 Consolidated 开头）；不是就 null */
export function consTableOf(row: MasterRow): string | null {
  const batch = String(row.cells[1] ?? '').trim()
  if (isConsolidatedBatch(batch)) return batch
  const source = String(row.cells[CONS_SOURCE_COL] ?? '').trim()
  return isConsolidatedBatch(source) ? source : null
}

/** 总表里有的 Consolidated 表，新的在前（按最后一行的位置） */
export function consTables(rows: readonly MasterRow[]): string[] {
  const seen = new Set<string>()
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (!isDataRow(row)) continue
    const t = consTableOf(row)
    if (t) seen.add(t)
  }
  return [...seen]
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
  /** 显示用的行；询价行是复制出来、批次列换成 PO 号的一份 */
  row: MasterRow
  index: number
  /** 批次列换成 PO 号时，总表里原来的询价批次 */
  batchNote?: string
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
 * 按 Consolidated 表排出视图：按表里的行序（PO 顺序）走，每行后面放别的批次里同 P/N 的行
 * （原表靠下 = 较新的在前；同一 P/N 在表里出现几次，询价行只跟在第一次后面）。
 * keep 是搜索条件：不满足的行不显示（表里的行和询价行一样按格子内容筛）。
 */
export function consolidatedView(
  rows: readonly MasterRow[],
  table: string,
  keep: (row: MasterRow) => boolean = () => true,
): ConsolidatedView {
  const name = table.trim()
  const own: number[] = []
  const ownSet = new Set<number>()
  const others = new Map<string, number[]>()
  rows.forEach((row, i) => {
    if (!isDataRow(row)) return
    if (consTableOf(row) === name) {
      own.push(i)
      ownSet.add(i)
    }
  })
  const pns = new Set(own.map((i) => normPn(rows[i]!.cells[3])).filter(Boolean))
  // 每个 P/N 在表里的 PO 号（B 列；早先整组一个组名的写法没有 PO 号，不换）
  const poOf = new Map<string, string[]>()
  for (const i of own) {
    const pn = normPn(rows[i]!.cells[3])
    const po = String(rows[i]!.cells[1] ?? '').trim()
    if (!pn || !po || isConsolidatedBatch(po)) continue
    const list = poOf.get(pn)
    if (!list) poOf.set(pn, [po])
    else if (!list.includes(po)) list.push(po)
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (!isDataRow(row) || ownSet.has(i)) continue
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
  // 询价行：批次列显示这个零件的 PO 号（同一零件在几张 PO 上就用「 / 」连起来），原批次放 batchNote
  const pushQuote = (j: number, pn: string) => {
    const row = rows[j]!
    const po = poOf.get(pn)?.join(' / ')
    const batch = String(row.cells[1] ?? '')
    if (!po || po === batch.trim()) {
      push(j)
      return
    }
    const cells = row.cells.slice()
    cells[1] = po
    const shown = withCells(row, cells)
    // 搜索按 PO 号或原批次都能搜到
    if (keep(shown) || keep(row)) items.push({ row: shown, index: j, batchNote: batch })
  }
  let parts = 0
  for (const i of own) {
    push(i)
    const pn = normPn(rows[i]!.cells[3])
    if (!pn) {
      parts += 1
      continue
    }
    if (done.has(pn)) continue
    done.add(pn)
    parts += 1
    for (const j of others.get(pn) ?? []) pushQuote(j, pn)
  }
  return { items, poRows: ownSet, parts, quoted: others.size }
}
