import { isDataRow, type MasterRow } from '@engine/index'

/**
 * 汇总页主表的排列方式（只改显示，导出、数据仍按原表顺序）：
 * - part：同一零件的不同数量挨在一起（原表顺序，默认）
 * - qty：每批里相同数量档的行挨在一起（数量从小到大，同一数量里按原来的零件顺序）
 */
export type RowOrder = 'part' | 'qty'

/** G 列数量：数字，或开头是数字的文本（"10"、"10 pcs"）；取不出为 null */
export function qtyOf(row: MasterRow): number | null {
  const v = row.cells[6]
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const m = /^\s*(\d+(?:\.\d+)?)/.exec(v.replace(/[,，]/g, ''))
  return m ? Number(m[1]) : null
}

/** 一批里的行按数量档排：数量小的在前，同一数量保持原顺序（零件顺序、套件合计行在最后）；没数量的放在这一批最后 */
function byQty<T extends { row: MasterRow }>(items: T[]): T[] {
  return items
    .map((it, i) => ({ it, i, q: qtyOf(it.row) }))
    .sort((a, b) => {
      if (a.q === null || b.q === null) return a.q === b.q ? a.i - b.i : a.q === null ? 1 : -1
      return a.q - b.q || a.i - b.i
    })
    .map((x) => x.it)
}

/**
 * 汇总页的显示顺序：最新批次在最上（按批次块倒序，B 列相同且相连的行算一块），
 * 块内按 order 排；空行（显示空行时）放最后。items 按原表顺序传入。
 */
export function displayOrder<T extends { row: MasterRow }>(items: readonly T[], order: RowOrder = 'part'): T[] {
  const data = items.filter((it) => isDataRow(it.row))
  const empty = items.filter((it) => !isDataRow(it.row))
  const blocks: { key: string; items: T[] }[] = []
  for (const it of data) {
    const key = String(it.row.cells[1] ?? '').trim()
    const last = blocks[blocks.length - 1]
    if (last && last.key === key) last.items.push(it)
    else blocks.push({ key, items: [it] })
  }
  blocks.reverse()
  return [...blocks.flatMap((b) => (order === 'qty' ? byQty(b.items) : b.items)), ...empty]
}
