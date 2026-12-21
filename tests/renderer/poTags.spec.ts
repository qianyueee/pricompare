import { describe, expect, it } from 'vitest'
import { KK_COL_COUNT, type MasterCell, type MasterRow } from '@engine/index'
import type { PoTagEntry } from '@shared/serverApi'
import { batchDate, buildPoTagIndex, poTagsText } from '../../src/renderer/src/utils/poTags'

function row(batch: string, pn: string, qty: number, prices: Partial<Record<'ztl' | 'hc' | 'skw' | 'xh', MasterCell>> = {}, ae: string | null = null): MasterRow {
  const cells: MasterCell[] = Array.from({ length: KK_COL_COUNT }, () => null)
  cells[0] = 1
  cells[1] = batch
  cells[3] = pn
  cells[6] = qty
  cells[8] = prices.ztl ?? null
  cells[9] = prices.hc ?? null
  cells[10] = prices.skw ?? null
  cells[12] = prices.xh ?? null
  cells[30] = ae
  return { cells }
}

const po = (no: string, vendor: string, date: string, pns: string[]): PoTagEntry => ({ po: no, vendor, date, pns })

describe('batchDate', () => {
  it('读批次名开头的日期', () => {
    expect(batchDate('20261211 Natalie A')).toBe('2026-12-11')
    expect(batchDate('20261215 PO 40005')).toBe('2026-12-15')
    expect(batchDate('HC报价 PriorTo20260703')).toBe('')
    expect(batchDate('202612110 x')).toBe('')
  })
})

describe('buildPoTagIndex', () => {
  it('整批下给一家：批次和每行都标同一个 PO', () => {
    const rows = [
      row('20261111 Natalie', '1111111-000', 10, { ztl: 300 }),
      row('20261111 Natalie', '1111111-000', 20, { ztl: 280 }),
      row('20261111 Natalie', '2222222-000_AB', 5, { ztl: 100 }),
    ]
    const idx = buildPoTagIndex(rows, [po('40001', 'ZTL', '2026-12-21', ['1111111-000', '2222222-000'])])
    expect(poTagsText(idx.byBatch.get('20261111 Natalie'))).toBe('PO40001 ZTL')
    expect([...idx.byRow.keys()].sort()).toEqual([0, 1, 2])
    expect(idx.unmatched).toEqual([])
  })

  it('拆分下单：各零件标各自的 PO，批次列出几张', () => {
    const rows = [
      row('20261120 Yao', '1111111-000', 10, { hc: 500, xh: 450 }),
      row('20261120 Yao', '2222222-000', 10, { hc: 200, xh: 260 }),
      row('20261120 Yao', '3333333-000', 10, { hc: 90 }),
    ]
    const idx = buildPoTagIndex(rows, [
      po('40002', 'XH', '2026-11-21', ['1111111-000']),
      po('40002A', 'HC', '2026-11-21', ['2222222-000']),
    ])
    expect(poTagsText(idx.byRow.get(0))).toBe('PO40002 XH')
    expect(poTagsText(idx.byRow.get(1))).toBe('PO40002A HC')
    expect(idx.byRow.has(2)).toBe(false) // 没下单的零件不标
    expect(poTagsText(idx.byBatch.get('20261120 Yao'))).toBe('PO40002 XH / PO40002A HC')
  })

  it('同一零件在几批里：先挑这家报了价的那批，再挑最新的；下单之后才询的不算', () => {
    const rows = [
      row('20261001 A', '1111111-000', 10, { ztl: 300 }), // 0 ZTL 报了价
      row('20261105 B', '1111111-000', 10, { hc: 280 }), // 1 更新，但 ZTL 没报
      row('20261210 C', '1111111-000', 10, { ztl: 250 }), // 2 下单之后才询
      row('20261115 D', '1111111-000', 10, { hc: 200 }), // 3
    ]
    const ztl = buildPoTagIndex(rows, [po('40003', 'ZTL', '2026-11-26', ['1111111-000'])])
    expect([...ztl.byRow.keys()]).toEqual([0])
    // 凯维没有报价：挑下单前最新的一批
    const skw = buildPoTagIndex(rows, [po('40004', 'SKW', '2026-11-26', ['1111111-000'])])
    expect([...skw.byRow.keys()]).toEqual([3])
  })

  it('同一天询价同一天下单也算；批次名没日期的排最后', () => {
    const rows = [row('HC报价 PriorTo20260703', '1111111-000', 1, { hc: 9 }), row('20261215 PO 40005', '1111111-000', 1)]
    const idx = buildPoTagIndex(rows, [po('40005', 'XH', '2026-12-15', ['1111111-000'])])
    expect([...idx.byRow.keys()]).toEqual([1])
  })

  it('Consolidated 表的行不标；总表里没有的料号记在 unmatched', () => {
    const cons = row('22566837', '1111111-000', 7, { skw: 400 }, 'Consolidated PO20261128KK')
    const idx = buildPoTagIndex([cons, row('20261101 X', '1111111-000', 7)], [po('40006', 'SKW', '2026-11-30', ['1111111-000', '9999999-000'])])
    expect([...idx.byRow.keys()]).toEqual([1])
    expect(idx.unmatched).toEqual([{ po: '40006', vendor: 'SKW', pn: '9999999-000' }])
  })

  it('套件：PO 上是套件号，同一批的套件合计行和各零件行都标', () => {
    const kit = 'KIT合计：1111111-000×1 + 2222222-000×2'
    const rows = [
      row('20261128 K', '1111111-000', 10, { ztl: 100 }),
      row('20261128 K', '2222222-000', 20, { ztl: 50 }),
      row('20261128 K', '8888888-002', 10, { ztl: 200 }, kit),
      row('20261128 K', '5555555-000', 10, { ztl: 1 }), // 不在套件里
      row('20261001 Old', '2222222-000', 20, { ztl: 60 }), // 别的批次的同一零件不标
    ]
    const idx = buildPoTagIndex(rows, [po('40007', 'ZTL', '2026-12-14', ['8888888-002'])])
    expect([...idx.byRow.keys()].sort()).toEqual([0, 1, 2])
  })

  it('同一行几张 PO 按下单日期排，同一张不重复', () => {
    const rows = [row('20261120 A', '6666666-000', 4)]
    const idx = buildPoTagIndex(rows, [
      po('40008', 'ZTL', '2026-12-15', ['6666666-000']),
      po('40009', 'SKW', '2026-11-25', ['6666666-000', '6666666-000']),
    ])
    expect(poTagsText(idx.byRow.get(0))).toBe('PO40009 SKW / PO40008 ZTL')
  })

  it('没有 PO 数据时什么都不标', () => {
    const idx = buildPoTagIndex([row('20261120 A', '1111111-000', 1)], [])
    expect(idx.byRow.size).toBe(0)
    expect(idx.byBatch.size).toBe(0)
  })
})
