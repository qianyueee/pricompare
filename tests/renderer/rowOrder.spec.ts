import { describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterRow } from '@engine/index'
import { displayOrder, qtyOf } from '../../src/renderer/src/utils/rowOrder'

function row(no: number | null, batch: string, pn: string, qty: MasterCell): MasterRow {
  const cells: MasterCell[] = Array.from({ length: KK_COL_COUNT }, () => null)
  cells[0] = no
  cells[1] = batch
  cells[3] = pn
  cells[6] = qty
  return { cells }
}

const placeholder = (no: number): MasterRow => ({ cells: [no, ...Array.from({ length: KK_COL_COUNT - 1 }, () => null)] })

const rows: MasterRow[] = [
  row(1, '20261201 Old', '1000001-000', 5), // 0
  row(2, '20261201 Old', '1000001-000', 1), // 1
  row(3, '20261210 New', '2000001-000', 1), // 2
  row(4, '20261210 New', '2000001-000', 5), // 3
  row(5, '20261210 New', '2000001-000', 10), // 4
  row(6, '20261210 New', '2000002-000', 1), // 5
  row(7, '20261210 New', '2000002-000', 5), // 6
  row(8, '20261210 New', '2000002-000', 10), // 7
  row(9, '20261210 New', '2000003-000', '10 pcs'), // 8 文本数量
  row(10, '20261210 New', '2000004-000', null), // 9 没写数量
  row(null, '20261210 New', '2000000-000', 5), // 10 套件合计行（5 套）
  placeholder(11), // 11
]
const items = rows.map((row, index) => ({ row, index }))
const order = (mode?: 'part' | 'qty', list = items) => displayOrder(list, mode).map((it) => it.index)

describe('汇总页排列方式', () => {
  it('取 G 列数量：数字、开头是数字的文本；取不出为 null', () => {
    expect(qtyOf(rows[0]!)).toBe(5)
    expect(qtyOf(rows[8]!)).toBe(10)
    expect(qtyOf(row(1, 'B', 'P', '1,000'))).toBe(1000)
    expect(qtyOf(rows[9]!)).toBeNull()
    expect(qtyOf(row(1, 'B', 'P', 'TBD'))).toBeNull()
  })

  it('默认按零件：最新批次在最上，批次里保持原顺序（同一零件的不同数量相邻）', () => {
    expect(order()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 0, 1, 11])
    expect(order('part')).toEqual(order())
  })

  it('按数量档：每批里相同数量的行相邻，数量从小到大，同一数量按原零件顺序，没数量的在最后', () => {
    expect(order('qty')).toEqual([
      2, 5, // 1 件
      3, 6, 10, // 5 件（套件合计行跟在这一档最后）
      4, 7, 8, // 10 件（含「10 pcs」）
      9, // 没写数量
      1, 0, // 较早的那一批也按数量排
      11, // 空行
    ])
  })

  it('显示空行时空行仍在最后，两种排列都一样', () => {
    expect(order('qty').at(-1)).toBe(11)
    expect(order('part').at(-1)).toBe(11)
  })

  it('搜索/筛选后的部分行也按同样规则排', () => {
    const picked = items.filter((it) => [0, 1, 3, 4, 6].includes(it.index))
    expect(order('part', picked)).toEqual([3, 4, 6, 0, 1])
    expect(order('qty', picked)).toEqual([3, 6, 4, 1, 0])
  })
})
