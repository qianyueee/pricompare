import { describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterRow } from '@engine/index'
import {
  consBatchOf,
  consFilterValue,
  consolidatedView,
  consTableOf,
  consTables,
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

  it('按组里的顺序，每行后面放各批的询价行（新的在前）；不在表里的零件和空行不显示', () => {
    const v = consolidatedView(rows, CONS)
    expect(v.items.map((it) => it.index)).toEqual([
      4, 8, 0, // 1131987：组里第一档，然后 20261130 55704、20260717 B
      5, // 0564236：只有组里这一行
      6, 3, 1, // 1321640：组里一行，然后带 _AB 后缀的、Yao-Chung 的
      7, // 没有 P/N 的 JIG
      9, // 1131987 另一档：按组里的顺序排在最后，询价已在第一档后面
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

describe('Consolidated 行的批次写 PO 号、AE 列写来自哪张表', () => {
  const TABLE = 'Consolidated PO20261128KK'
  const po = (no: number, poNo: string, line: number, pn: string | null, qty: number, k: MasterCell = null): MasterRow => {
    const r = row(no, poNo, pn ?? '', qty, k)
    r.cells[2] = line
    if (!pn) r.cells[3] = null
    r.cells[30] = TABLE
    return r
  }
  const rows2: MasterRow[] = [
    row(1, '20261113 Amit', '1328461-000', 3), // 0
    row(2, '20261113 Amit', '1276190-000', 3), // 1
    row(3, '20261117 Yao-Chung', '1321640-000', 7), // 2
    po(4, '22565457', 10, '1321640-000', 7), // 3
    po(5, '22567829', 10, '1328461-000', 1), // 4
    po(6, '22567829', 20, '1276190-000', 1), // 5
    po(7, '22567832', 10, '1328461-000', 1), // 6 同一零件在第二张 PO 上
    po(8, '22567832', 20, '1276190-000', 1), // 7
    po(9, 'ZNG0336471', 10, '0672112-000', 1), // 8
    po(10, '22565340', 10, null, 2), // 9 JIG
    row(11, '20261201 Late', '1328461-000', 1), // 10 后来又询了一次
  ]

  it('认出来源表：B 列或 AE 列以 Consolidated 开头', () => {
    expect(consTableOf(rows2[3]!)).toBe(TABLE)
    expect(consTableOf(rows2[0]!)).toBeNull()
    expect(consTableOf(row(1, TABLE, '1-000', 1))).toBe(TABLE) // 早先整组一个组名的写法
    expect(consTables(rows2)).toEqual([TABLE])
  })

  it('按表里的 PO 顺序排，同一零件的询价只跟在第一次出现后面', () => {
    const v = consolidatedView(rows2, TABLE)
    expect(v.items.map((it) => it.index)).toEqual([
      3, 2, // 22565457-10 1321640 + Yao-Chung
      4, 10, 0, // 22567829-10 1328461 + 后来那次、Amit
      5, 1, // 22567829-20 1276190 + Amit
      6, // 22567832-10 1328461（询价已在上面）
      7, // 22567832-20 1276190
      8, // ZNG0336471
      9, // JIG
    ])
    expect([...v.poRows].sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7, 8, 9])
    expect(v.parts).toBe(5)
    expect(v.quoted).toBe(3)
  })

  it('询价行的批次列显示 PO 号（同一零件几张 PO 就连起来），原批次放 batchNote，总表不动', () => {
    const v = consolidatedView(rows2, TABLE)
    const shown = Object.fromEntries(v.items.map((it) => [it.index, [it.row.cells[1], it.batchNote]]))
    expect(shown[2]).toEqual(['22565457', '20261117 Yao-Chung'])
    expect(shown[10]).toEqual(['22567829 / 22567832', '20261201 Late'])
    expect(shown[0]).toEqual(['22567829 / 22567832', '20261113 Amit'])
    expect(shown[1]).toEqual(['22567829 / 22567832', '20261113 Amit'])
    expect(shown[3]).toEqual(['22565457', undefined]) // 表里自己的行原样
    expect(v.items.find((it) => it.index === 2)!.row.cells[3]).toBe('1321640-000') // 别的格子照旧
    expect(rows2[2]!.cells[1]).toBe('20261117 Yao-Chung') // 总表里的行没改
  })

  it('搜 PO 号或原批次都能搜到询价行', () => {
    const byPo = consolidatedView(rows2, TABLE, (r) => String(r.cells[1]).includes('22565457'))
    expect(byPo.items.map((it) => it.index)).toEqual([3, 2])
    const byBatch = consolidatedView(rows2, TABLE, (r) => String(r.cells[1]).includes('Yao-Chung'))
    expect(byBatch.items.map((it) => it.index)).toEqual([2])
  })

  it('早先整组一个组名的写法没有 PO 号：询价行批次不换', () => {
    const v = consolidatedView(rows, CONS)
    expect(v.items.every((it) => it.batchNote === undefined)).toBe(true)
    expect(v.items.find((it) => it.index === 8)!.row).toBe(rows[8])
  })
})
