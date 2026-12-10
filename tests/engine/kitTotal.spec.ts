import { describe, expect, it } from 'vitest'
import {
  KK_COL,
  KK_COL_COUNT,
  applyMasterOp,
  formatKitSpec,
  isKitTotalRow,
  opShiftsRows,
  parseKitSpec,
  planMerge,
  quoteEaFor,
  refreshKitTotals,
  roundQuoteEa,
} from '@engine/index'
import type { AddRowInput, MasterCell, MasterData, MasterRow } from '@engine/index'
import { makeQuote } from '../fixtures/rows'

function row(vals: Record<number, MasterCell>, origin?: 'intake'): MasterRow {
  const cells = Array.from({ length: KK_COL_COUNT }, () => null as MasterCell)
  for (const [k, v] of Object.entries(vals)) cells[Number(k)] = v
  return origin ? { cells, origin } : { cells }
}

const mkMaster = (rows: MasterRow[]): MasterData => ({
  rows,
  sheetName: 'KK询价汇总',
  passthrough: [],
  sourceFileName: 'KK询价汇总表.xlsm',
  importedAt: 1,
})

const I = KK_COL.vendorSlotStart // ZTL
const J = I + 1 // HC
const K = I + 2 // SKW
const N = KK_COL.vendorSlotEnd // WK
const H = KK_COL.quoteEach
const U = KK_COL.quoteEa
const AE = KK_COL.comment2
const BATCH = '20261128 0842828-002_KIT'
const HC = { batch: BATCH, vendorSlot: J, vendorId: 'hc', vendorDisplay: 'HC' }

const kitInputs = (tiers: number[], members: { pn: string; per: number }[], pn = '0842828-002'): AddRowInput[] =>
  tiers.map((qty) => ({ pn, rev: 'aa', qty, kit: { members } }))

describe('套件合计行：标记', () => {
  it('AE 列「KIT合计：A×1 + B×2」认得出，用量不写按 1，全角冒号/加号、x/* 都认', () => {
    const t = formatKitSpec([
      { pn: '0966628-000', per: 1 },
      { pn: '1012036-000', per: 2 },
    ])
    expect(t).toBe('KIT合计：0966628-000×1 + 1012036-000×2')
    expect(parseKitSpec(t)).toEqual([
      { pn: '0966628-000', per: 1 },
      { pn: '1012036-000', per: 2 },
    ])
    expect(parseKitSpec('kit合计: A-1 x3 ＋ B-2,C-3*2')).toEqual([
      { pn: 'A-1', per: 3 },
      { pn: 'B-2', per: 1 },
      { pn: 'C-3', per: 2 },
    ])
    expect(parseKitSpec('Consolidated PO20261128KK')).toEqual([])
    expect(isKitTotalRow(row({ [AE]: t }))).toBe(true)
    expect(isKitTotalRow(row({ [AE]: 'HC:形位公差最小0.02' }))).toBe(false)
  })
})

describe('套件合计行：询价时预建（零件行 + 合计行一起建）', () => {
  const members = [
    { pn: 'P-1', per: 1 },
    { pn: 'P-2', per: 2 },
  ]
  const parts: AddRowInput[] = [
    { item: '1', pn: 'P-1', qty: 10, cleaningSpec: 'L10' },
    { item: '1', pn: 'P-1', qty: 20, cleaningSpec: 'L10' },
    { item: '2', pn: 'P-2', qty: 20, cleaningSpec: 'L30' },
    { item: '2', pn: 'P-2', qty: 40, cleaningSpec: 'L30' },
  ]
  const base = () => mkMaster([row({ 0: 7, 1: '20261001 A', 3: 'X', 6: 1, 9: 100 })])

  it('合计行接在本组零件行后面：A 空着，D = 套件料号，F = KIT TOTAL，G = 套数，AE = 组成；没报价时价格全空', () => {
    const r = applyMasterOp(base(), { kind: 'addRows', batch: BATCH, rows: [...parts, ...kitInputs([10, 20], members)], origin: 'intake' })
    expect(r.added).toEqual({ add: 6, skip: 0 })
    const rows = r.master.rows
    expect(rows.map((x) => x.cells[0])).toEqual([7, 8, 9, 10, 11, null, null])
    const kit = rows[5]!
    expect(kit.cells.slice(0, 8)).toEqual([null, BATCH, null, '0842828-002', 'AA', 'KIT TOTAL 套件合计', 10, null])
    expect(kit.cells[AE]).toBe('KIT合计：P-1×1 + P-2×2')
    expect(rows[6]!.cells[KK_COL.qty]).toBe(20)
    for (const { col } of [{ col: I }, { col: J }, { col: K }, { col: U }]) expect(kit.cells[col]).toBeNull()
    // 只往表尾加也算「会挪行」（保守：往组里插合计行时后面的行要往下挪）
    expect(opShiftsRows({ kind: 'addRows', batch: BATCH, rows: kitInputs([10], members) })).toBe(true)
    // 重跑：零件行、合计行都跳过
    const again = applyMasterOp(r.master, { kind: 'addRows', batch: BATCH, rows: [...parts, ...kitInputs([10, 20], members)], origin: 'intake' })
    expect(again.added).toEqual({ add: 0, skip: 6 })
    // 撤销回到原表
    expect(applyMasterOp(r.master, r.inverse!).master.rows).toEqual(base().rows)
  })

  it('报价并入零件行后合计自动跟着算：一家只报了一部分写「缺N项」，报全了写合计；H = Σ 零件 H × 用量，U = Σ 零件对客价 × 用量', () => {
    let m = applyMasterOp(base(), { kind: 'addRows', batch: BATCH, rows: [...parts, ...kitInputs([10, 20], members)], origin: 'intake' }).master
    // 零件行 G 写的是件数（P-2 每套 2 件：10 套 = 20 件）
    m = applyMasterOp(m, { kind: 'merge', quotes: [makeQuote('P-1', { qty: 10, amount: 100 }), makeQuote('P-1', { qty: 20, amount: 90 })], options: HC }).master
    let kit10 = m.rows[5]!
    expect(kit10.cells[J]).toBe('缺1项')
    expect(kit10.cells[H]).toBe('缺1项')
    expect(kit10.cells[U]).toBeNull()
    const r = applyMasterOp(m, {
      kind: 'merge',
      quotes: [makeQuote('P-2', { qty: 20, amount: 50.5 }), makeQuote('P-2', { qty: 40, amount: 40 })],
      options: HC,
    })
    m = r.master
    kit10 = m.rows[5]!
    const kit20 = m.rows[6]!
    expect(kit10.cells[J]).toBe(100 + 50.5 * 2)
    expect(kit20.cells[J]).toBe(90 + 40 * 2)
    expect(kit10.cells[H]).toBe(100 + 51 * 2) // 零件 H 向上取整到个位：51
    // 对客价按各零件自己的清洗等级（P-1 L10 ×4.8、P-2 L30 ×4.2）
    expect(kit10.cells[U]).toBe(roundQuoteEa((100 / 6.7) * 4.8) + 2 * roundQuoteEa((51 / 6.7) * 4.2))
    expect(quoteEaFor(kit10.cells)).toMatchObject({ value: kit10.cells[U], fixed: true })
    // 撤销这次并入：零件行回去，合计也回到「缺1项」
    const undone = applyMasterOp(m, r.inverse!).master
    expect(undone.rows[5]!.cells[J]).toBe('缺1项')
  })
})

describe('套件合计行：补到已有的组里（组在表中间）', () => {
  const B2 = '20261128 Other'
  const base = () =>
    mkMaster([
      row({ 0: 1, 1: BATCH, 2: 1, 3: '0842828-002', 6: 10, [K]: '无', 26: '组装BOM' }, 'intake'),
      row({ 0: 2, 1: BATCH, 2: 2, 3: '0966628-000', 6: 10, [H]: 127, [I]: 95, [J]: 113, [K]: '无', [N]: 172.33, 25: 'L10' }, 'intake'),
      row({ 0: 3, 1: BATCH, 2: 2, 3: '0966628-000', 6: 20, [H]: 102, [I]: 67, [J]: 91, [K]: '无', [N]: 146.9, 25: 'L10' }, 'intake'),
      row({ 0: 4, 1: BATCH, 2: 3, 3: '1012036-000', 6: 10, [H]: 151, [I]: 95, [J]: 136, [K]: '无', [N]: 219.22, 25: 'L10' }, 'intake'),
      row({ 0: 5, 1: BATCH, 2: 3, 3: '1012036-000', 6: 20, [H]: 122, [I]: 65, [J]: 113, [K]: '无', [N]: 185.32, 25: 'L10' }, 'intake'),
      row({ 0: 9, 1: B2, 3: 'Z-1', 6: 1, [J]: 10 }),
    ])
  const members = [
    { pn: '0966628-000', per: 1 },
    { pn: '1012036-000', per: 1 },
  ]

  it('插在本组最后一行后面，后面的组往下挪，A 列序号一个都不改；撤销完全还原', () => {
    const m = base()
    const r = applyMasterOp(m, { kind: 'addRows', batch: BATCH, rows: kitInputs([10, 20], members), origin: 'intake' })
    const rows = r.master.rows
    expect(rows.map((x) => x.cells[0])).toEqual([1, 2, 3, 4, 5, null, null, 9])
    expect(rows[5]!.cells[KK_COL.qty]).toBe(10)
    expect(rows[6]!.cells[KK_COL.qty]).toBe(20)
    expect(rows[7]!.cells[KK_COL.name]).toBe(B2)
    // 已有的行一格没动
    expect([...rows.slice(0, 5), rows[7]]).toEqual(m.rows)
    const k10 = rows[5]!.cells
    expect([k10[I], k10[J], k10[K], k10[N], k10[H]]).toEqual([95 + 95, 113 + 136, '无', 391.55, 127 + 151])
    const k20 = rows[6]!.cells
    expect([k20[I], k20[J], k20[N], k20[H]]).toEqual([67 + 65, 91 + 113, 332.22, 102 + 122])
    expect(applyMasterOp(r.master, r.inverse!).master.rows).toEqual(m.rows)
  })

  it('报价从不落在合计行上：总成本身（同 P/N 同数量）的报价落到总成那行', () => {
    const m = applyMasterOp(base(), {
      kind: 'addRows',
      batch: BATCH,
      rows: kitInputs([10, 20], members),
      origin: 'intake',
    }).master
    const plan = planMerge(m, [makeQuote('0842828-002', { qty: 10, amount: 2000 })], HC)
    expect(plan.actions.map((a) => [a.kind, a.rowIndex])).toEqual([['fill', 0]])
    // 零件报价改了 → 合计跟着变
    const r = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 1, col: J, value: 120 }] })
    expect(r.master.rows[5]!.cells[J]).toBe(120 + 136)
  })

  it('零件行 G 写的是套数、每套用量 > 1：按套数那行的单价 × 用量', () => {
    const m = applyMasterOp(base(), {
      kind: 'addRows',
      batch: BATCH,
      rows: kitInputs([10, 20], [
        { pn: '0966628-000', per: 2 },
        { pn: '1012036-000', per: 1 },
      ]),
      origin: 'intake',
    }).master
    expect(m.rows[5]!.cells[J]).toBe(113 * 2 + 136)
    expect(m.rows[6]!.cells[J]).toBe(91 * 2 + 113)
  })

  it('改 AE 里的组成，合计跟着重算；不在组里的零件算缺', () => {
    let m = applyMasterOp(base(), { kind: 'addRows', batch: BATCH, rows: kitInputs([10], members), origin: 'intake' }).master
    m = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 5, col: AE, value: 'KIT合计：0966628-000×3 + NOPE-1×1' }] }).master
    expect(m.rows[5]!.cells[J]).toBe('缺1项')
    m = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 5, col: AE, value: 'KIT合计：0966628-000×3' }] }).master
    expect(m.rows[5]!.cells[J]).toBe(113 * 3)
  })

  it('没有合计行的总表：重算什么都不做，返回同一个对象', () => {
    const m = base()
    expect(refreshKitTotals(m)).toEqual({ master: m, changed: 0 })
  })
})
