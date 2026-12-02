import { describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterRow } from '@engine/index'
import {
  consBatchOf,
  consFilterValue,
  consolidatedView,
  filterLabel,
  isConsolidatedBatch,
} from '../../src/renderer/src/utils/consolidated'

const CONS = 'Consolidated PO20261128KK'

function row(no: number, batch: string, pn: string, qty: number | null, k: MasterCell = null): MasterRow {
  const cells: MasterCell[] = Array.from({ length: KK_COL_COUNT }, () => null)
  cells[0] = no
  cells[1] = batch
  cells[3] = pn
  cells[6] = qty
  cells[10] = k
  return { cells }
}

const placeholder = (no: number): MasterRow => ({ cells: [no, ...Array.from({ length: KK_COL_COUNT - 1 }, () => null)] })

const rows: MasterRow[] = [
  row(1, '20260717 B', '1131987-000', 10), // 0
  row(2, '20261117 Yao-Chung', '1321640-000', 3), // 1
  row(3, '20261117 Yao-Chung', '9999999-000', 3), // 2 不在 Consolidated 表里
  row(4, '20261124 1321640-000_AB', '1321640-000_AB', 7), // 3 料号带版本后缀
  row(5, CONS, '1131987-000', 20, 480), // 4
  row(6, CONS, '0564236-000', 1, 250), // 5 别的批次没询过
  row(7, CONS, '1321640-000', 7), // 6
  { cells: [8, CONS, null, null, null, 'JIG, STOPPER, ENCODER WHEEL', 2, ...Array.from({ length: KK_COL_COUNT - 7 }, () => null)] }, // 7 没有 P/N
  row(9, '20261130 55704', '1131987-000', 20), // 8 Consolidated 之后才询的
  row(10, CONS, '1131987-000', 40, 470), // 9 同一零件另一档数量
  placeholder(11), // 10
]

describe('Consolidated 视图', () => {
  it('认组名：Consolidated 开头的才算', () => {
    expect(isConsolidatedBatch(CONS)).toBe(true)
    expect(isConsolidatedBatch('consolidated_PO20261205KK')).toBe(true)
    expect(isConsolidatedBatch('20261130 66793')).toBe(false)
    expect(consBatchOf(consFilterValue(CONS))).toBe(CONS)
    expect(consBatchOf('20261130 66793')).toBeNull()
    expect(filterLabel(consFilterValue(CONS))).toBe(CONS)
    expect(filterLabel('20261130 66793')).toBe('20261130 66793')
  })

  it('每个零件先放 Consolidated 组的行，再放各批的询价行（新的在前）；不在表里的零件和空行不显示', () => {
    const v = consolidatedView(rows, CONS)
    expect(v.items.map((it) => it.index)).toEqual([
      4, 9, 8, 0, // 1131987：组里两档，然后 20261130 55704、20260717 B
      5, // 0564236：只有组里这一行
      6, 3, 1, // 1321640：组里一行，然后带 _AB 后缀的、Yao-Chung 的
      7, // 没有 P/N 的 JIG
    ])
    expect([...v.poRows].sort((a, b) => a - b)).toEqual([4, 5, 6, 7, 9])
    expect(v.parts).toBe(4)
    expect(v.quoted).toBe(2)
  })

  it('搜索只在视图里筛，组里的行也按内容筛', () => {
    const v = consolidatedView(rows, CONS, (r) => String(r.cells[3] ?? '').includes('1321640'))
    expect(v.items.map((it) => it.index)).toEqual([6, 3, 1])
    expect(v.parts).toBe(4) // 统计还是整张表的
  })

  it('总表里没有这一组：视图是空的', () => {
    const v = consolidatedView(rows, 'Consolidated PO20990101KK')
    expect(v.items).toEqual([])
    expect(v.parts).toBe(0)
  })
})
