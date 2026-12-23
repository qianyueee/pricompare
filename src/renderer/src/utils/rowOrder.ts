import { isDataRow, isKitTotalRow, type MasterRow } from '@engine/index'

/**
 * 汇总页主表的排列方式（只改显示，导出、数据仍按原表顺序）：
 * - part：同一零件的不同数量挨在一起（原表顺序，默认）
 * - qty：每批里同一数量档的行挨在一起：先是各零件的第 1 档，再第 2 档…；同一档里按原来的零件顺序
 */
export type RowOrder = 'part' | 'qty'

/** 同一零件：P/N（没有时用描述）；套件合计行和同号的零件行分开算 */
function partKey(row: MasterRow, index: number): string {
  const pn = String(row.cells[3] ?? '').trim().toUpperCase()
  const desc = String(row.cells[5] ?? '').trim().toUpperCase()
  const base = pn ? `pn:${pn}` : desc ? `desc:${desc}` : `row:${index}`
  return isKitTotalRow(row) ? `kit:${base}` : base
}

/**
 * 一批里的行按数量档排。档 = 这个零件在这一批里的第几个数量（按原表出现的先后）：
 * 套件里一套用 2 件的零件数量是 20/30/50，和整套 10/15/25 照样各归第 1、2、3 档；
 * 只有一个数量的零件算第 1 档。同一档里保持原顺序（零件顺序，套件合计行在这一档最后）。
 */
function byTier<T extends { row: MasterRow; index: number }>(items: T[]): T[] {
  const seen = new Map<string, number>()
  return items
    .map((it, i) => {
      const key = partKey(it.row, it.index)
      const tier = seen.get(key) ?? 0
      seen.set(key, tier + 1)
      return { it, i, tier }
    })
    .sort((a, b) => a.tier - b.tier || a.i - b.i)
    .map((x) => x.it)
}

/**
 * 汇总页的显示顺序：最新批次在最上（按批次块倒序，B 列相同且相连的行算一块），
 * 块内按 order 排；空行（显示空行时）放最后。items 按原表顺序传入。
 */
export function displayOrder<T extends { row: MasterRow; index: number }>(
  items: readonly T[],
  order: RowOrder = 'part',
): T[] {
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
  return [...blocks.flatMap((b) => (order === 'qty' ? byTier(b.items) : b.items)), ...empty]
}
