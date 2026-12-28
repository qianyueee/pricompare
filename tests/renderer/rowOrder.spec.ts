import { describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterRow } from '@engine/index'
import { displayOrder } from '../../src/renderer/src/utils/rowOrder'

function row(no: number | null, batch: string, pn: string, qty: MasterCell, kit = false): MasterRow {
  const cells: MasterCell[] = Array.from({ length: KK_COL_COUNT }, () => null)
  cells[0] = no
  cells[1] = batch
  cells[3] = pn
  cells[6] = qty
  if (kit) {
    cells[5] = 'KIT TOTAL 套件合计'
    cells[30] = 'KIT合计：2000001-000×1 + 2000002-000×2'
  }
  return { cells }
}

const placeholder = (no: number): MasterRow => ({ cells: [no, ...Array.from({ length: KK_COL_COUNT - 1 }, () => null)] })

// 套件批次：2000002 一套用 2 件，数量 20/50 对应整套 10/25 套
const rows: MasterRow[] = [
  row(1, '20261201 Old', '1000001-000', 1), // 0
  row(2, '20261201 Old', '1000001-000', 5), // 1
  row(3, '20261201 Old', '1000002-000', 1), // 2
  row(4, '20261201 Old', '1000002-000', 5), // 3
  row(5, '20261210 Kit', '2000001-000', 10), // 4
  row(6, '20261210 Kit', '2000001-000', 25), // 5
  row(7, '20261210 Kit', '2000002-000', 20), // 6
  row(8, '20261210 Kit', '2000002-000', 50), // 7
  row(9, '20261210 Kit', '2000003-000', '10 pcs'), // 8 只有一个数量
  row(null, '20261210 Kit', '2000000-000', 10, true), // 9 套件合计 10 套
  row(null, '20261210 Kit', '2000000-000', 25, true), // 10 套件合计 25 套
  placeholder(11), // 11
]
const items = rows.map((row, index) => ({ row, index }))
const order = (mode?: 'part' | 'qty', list = items) => displayOrder(list, mode).map((it) => it.index)

describe('汇总页排列方式', () => {
  it('默认按零件：最新批次在最上，批次里保持原顺序（同一零件的不同数量相邻）', () => {
    expect(order()).toEqual([4, 5, 6, 7, 8, 9, 10, 0, 1, 2, 3, 11])
    expect(order('part')).toEqual(order())
  })

  it('按数量档：先各零件第 1 档、再第 2 档；一套用 2 件的零件也归同一档，套件合计行在这一档最后', () => {
    expect(order('qty')).toEqual([
      4, 6, 8, 9, // 第 1 档：10 套 / 20 件 / 只有一个数量的 / 合计 10 套
      5, 7, 10, // 第 2 档：25 套 / 50 件 / 合计 25 套
      0, 2, // 较早的那一批：1 件
      1, 3, // 5 件
      11, // 空行仍在最后
    ])
  })

  it('套件合计行和同号的零件行分开算档', () => {
    const asm = [
      row(1, 'B', '3000000-000', 10), // 0 总成本身 10 套
      row(2, 'B', '3000000-000', 25), // 1 总成本身 25 套
      row(3, 'B', '3000001-000', 10), // 2
      row(4, 'B', '3000001-000', 25), // 3
      row(null, 'B', '3000000-000', 10, true), // 4
      row(null, 'B', '3000000-000', 25, true), // 5
    ].map((row, index) => ({ row, index }))
    expect(order('qty', asm)).toEqual([0, 2, 4, 1, 3, 5])
  })

  it('没有 P/N 的行按描述认零件；搜索/筛选后的部分行也按同样规则排', () => {
    const jig = (no: number, qty: number): MasterRow => {
      const r = row(no, 'J', '', qty)
      r.cells[5] = 'JIG, STOPPER'
      return r
    }
    const list = [jig(1, 1), jig(2, 3), row(3, 'J', '4000001-000', 1), row(4, 'J', '4000001-000', 3)].map((row, index) => ({
      row,
      index,
    }))
    expect(order('qty', list)).toEqual([0, 2, 1, 3])
    const picked = items.filter((it) => [0, 1, 3, 4, 6].includes(it.index))
    expect(order('part', picked)).toEqual([4, 6, 0, 1, 3])
    expect(order('qty', picked)).toEqual([4, 6, 0, 3, 1])
  })

  it('有套件合计行的批次：隔开的行、兄弟批次并成一块，合计行固定在这一批最后', () => {
    const list = [
      row(1, '20261206 K（1/3）', '5000001-000', 1), // 0
      row(2, '20261206 K（2/3）', '5000002-000', 1), // 1
      row(3, '20261207 M', '6000001-000', 1), // 2
      row(4, '20261207 M', '6000002-000', 1), // 3
      row(5, '20261206 K（1/3）', '5000003-000', 1), // 4
      row(null, '20261206 K（1/3）', '5000000-000', 1, true), // 5 合计行
      row(6, '20261206 K（2/3）', '5000004-000', 1), // 6 合计行后面又补录的零件
      row(7, '20261208 N', '7000001-000', 1), // 7
      row(8, '20261207 M', '6000003-000', 1), // 8 没有合计行的批次：照旧，隔开的行另算一块
    ].map((row, index) => ({ row, index }))
    expect(order('part', list)).toEqual([8, 7, 2, 3, 0, 1, 4, 6, 5])
    expect(order('qty', list)).toEqual([8, 7, 2, 3, 0, 1, 4, 6, 5])
  })

  it('按数量档：零件的档数比合计行多，多出来的档放进最后一档，最后一行仍是合计行', () => {
    const list = [
      row(1, 'K', '8000001-000', 5), // 0
      row(2, 'K', '8000001-000', 10), // 1
      row(3, 'K', '8000002-000', 10), // 2
      row(4, 'K', '8000002-000', 20), // 3
      row(5, 'K', '8000002-000', 45), // 4
      row(null, 'K', '8000000-000', 5, true), // 5
      row(null, 'K', '8000000-000', 10, true), // 6
      row(6, 'K', '8000002-000', 60), // 7
    ].map((row, index) => ({ row, index }))
    expect(order('qty', list)).toEqual([0, 2, 5, 1, 3, 4, 7, 6])
    expect(order('part', list)).toEqual([0, 1, 2, 3, 4, 7, 5, 6])
  })
})
