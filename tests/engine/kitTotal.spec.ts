import { describe, expect, it } from 'vitest'
import {
  KK_COL,
  KK_COL_COUNT,
  applyMasterOp,
  batchFamily,
  classifyNote,
  formatKitSpec,
  kitBreakdown,
  kitCellTip,
  kitMissingText,
  missingText,
  vendorNote,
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

describe('套件合计行：报价单号', () => {
  const V = KK_COL.quoteNo
  const kitV = (vals: (string | null)[], extra = '') => {
    const parts = vals.map((v, k) => row({ 1: BATCH, 3: `P-${k}`, 6: 1, [I]: 10, [V]: v }))
    const kit = row({ 1: BATCH, 3: 'KIT', 6: 1, [AE]: `KIT合计：${vals.map((_, k) => `P-${k}×1`).join(' + ')}${extra}` })
    return refreshKitTotals(mkMaster([...parts, kit])).master.rows.at(-1)!.cells[V]
  }

  it('各零件同一个单号才写；清单里有、总表里还没有行的零件不管', () => {
    expect(kitV(['KZ20261202B', 'KZ20261202B'])).toBe('KZ20261202B')
    expect(kitV(['KZ20261202B', 'KZ20261202B'], ' + NO-ROW×2')).toBe('KZ20261202B')
    expect(kitV(['KZ20261202B', 'KZ20261204F'])).toBeNull()
    expect(kitV(['KZ20261202B', null])).toBeNull()
  })
})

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

  it('报价并入零件行后合计自动跟着算：一家只报了一部分写已报部分的总价、没报的零件格写「未报」，报全了写合计；H = Σ 零件 H × 用量，U = Σ 零件对客价 × 用量', () => {
    let m = applyMasterOp(base(), { kind: 'addRows', batch: BATCH, rows: [...parts, ...kitInputs([10, 20], members)], origin: 'intake' }).master
    // 零件行 G 写的是件数（P-2 每套 2 件：10 套 = 20 件）
    m = applyMasterOp(m, { kind: 'merge', quotes: [makeQuote('P-1', { qty: 10, amount: 100 }), makeQuote('P-1', { qty: 20, amount: 90 })], options: HC }).master
    let kit10 = m.rows[5]!
    expect(kit10.cells[J]).toBe(100)
    expect(kit10.cells[H]).toBe(100)
    expect(kit10.cells[U]).toBe(roundQuoteEa((100 / 6.7) * 4.8))
    // HC 报了套件里的 P-1、没报 P-2：P-2 两行 HC 那格写「未报」；别的家一项都没报，不写
    expect([m.rows[3]!.cells[J], m.rows[4]!.cells[J]]).toEqual(['未报', '未报'])
    expect(m.rows[3]!.cells[I]).toBeNull()
    // 再算一遍什么都不变
    expect(refreshKitTotals(m).changed).toBe(0)
    // 「未报」的格之后照样能并入报价（当空格填，不算修订）
    const plan = planMerge(m, [makeQuote('P-2', { qty: 20, amount: 50.5 })], HC)
    expect(plan.actions.map((a) => [a.kind, a.rowIndex])).toEqual([['fill', 3]])
    expect(plan.warnings).toEqual([])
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
    // 撤销这次并入：零件行回去（「未报」），合计也回到只有 P-1
    const undone = applyMasterOp(m, r.inverse!).master
    expect(undone.rows[3]!.cells[J]).toBe('未报')
    expect(undone.rows[5]!.cells[J]).toBe(100)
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

  it('改 AE 里的组成，合计跟着重算；不在组里的零件不算进去', () => {
    let m = applyMasterOp(base(), { kind: 'addRows', batch: BATCH, rows: kitInputs([10], members), origin: 'intake' }).master
    m = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 5, col: AE, value: 'KIT合计：0966628-000×3 + NOPE-1×1' }] }).master
    expect(m.rows[5]!.cells[J]).toBe(113 * 3)
    expect(kitBreakdown(m.rows).get(5)!.cols.find((c) => c.col === J)!.missing).toEqual([
      { pn: 'NOPE-1', per: 1, reason: '这一组没询这个零件' },
    ])
    m = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 5, col: AE, value: 'KIT合计：0966628-000×3' }] }).master
    expect(m.rows[5]!.cells[J]).toBe(113 * 3)
  })

  it('没有合计行的总表：重算什么都不做，返回同一个对象', () => {
    const m = base()
    expect(refreshKitTotals(m)).toEqual({ master: m, changed: 0 })
  })
})

describe('套件合计行：兄弟批次、[客供] 标记', () => {
  it('批次名去掉「（1/3）」「(2/3)」「补充」就是兄弟批次', () => {
    expect(batchFamily('20261206 0994325-003 0994326-003（1/3）')).toBe('20261206 0994325-003 0994326-003')
    expect(batchFamily('20261206 X (2/3)')).toBe('20261206 X')
    expect(batchFamily('20261207 Marc 补充')).toBe('20261207 Marc')
    expect(batchFamily('20261207 Marc')).toBe('20261207 Marc')
    expect(batchFamily('20261201 Marc A')).toBe('20261201 Marc A')
  })

  it('AE 零件后面的 [客供] [外购] [不含] 认得出、写得回去；别的方括号当没写', () => {
    const t = 'KIT合计：A-1×1 + B-2×2[客供] + C-3×1【外购】 + D-4×1 [不含] + E-5×1[随便]'
    expect(parseKitSpec(t)).toEqual([
      { pn: 'A-1', per: 1 },
      { pn: 'B-2', per: 2, tag: '客供' },
      { pn: 'C-3', per: 1, tag: '外购' },
      { pn: 'D-4', per: 1, tag: '不含' },
      { pn: 'E-5', per: 1 },
    ])
    expect(formatKitSpec(parseKitSpec(t))).toBe('KIT合计：A-1×1 + B-2×2[客供] + C-3×1[外购] + D-4×1[不含] + E-5×1')
  })

  const B1 = '20261206 Door（1/3）'
  const B2 = '20261206 Door（2/3）'
  const kitRow = (spec: string) => row({ 1: B1, 3: 'KIT-1', 5: 'KIT TOTAL 套件合计', 6: 1, [AE]: spec })
  const parts = () => [
    row({ 0: 1, 1: B1, 3: 'P-1', 6: 1, [H]: 100, [I]: 100, [J]: 100 }),
    row({ 0: 2, 1: B1, 3: 'P-2', 6: 1, [H]: 50, [J]: 50, 29: 'ZTL 20261212:没报，原话「我们价格没有优势，所以没报」' }),
    row({ 0: 3, 1: B2, 3: 'P-3', 6: 1, [H]: 30, [I]: 30, [J]: 30 }),
    // 别的批次里同料号的行不算（不是兄弟批次）
    row({ 0: 4, 1: '20261101 Other', 3: 'P-2', 6: 1, [I]: 999 }),
  ]

  it('零件在兄弟批次里也算进合计；本批没有、兄弟批次也没有才算缺', () => {
    const m = applyMasterOp(mkMaster([...parts(), kitRow('KIT合计：P-1×1 + P-2×2 + P-3×1')]), {
      kind: 'setCells',
      cells: [],
    }).master
    const k = m.rows[4]!.cells
    expect(k[J]).toBe(100 + 50 * 2 + 30)
    expect(k[H]).toBe(100 + 50 * 2 + 30)
    // ZTL 没报 P-2（备注说价格没优势）：合计只加报了的，P-2 那格写「没优势」；别的批次的同料号行不动
    expect(k[I]).toBe(100 + 30)
    expect(m.rows[1]!.cells[I]).toBe('没优势')
    expect(m.rows[3]!.cells[I]).toBe(999)
  })

  it('标了 [客供] 的零件不算进合计，也不算缺', () => {
    const m = applyMasterOp(mkMaster([...parts(), kitRow('KIT合计：P-1×1 + P-2×2[客供] + P-3×1')]), {
      kind: 'setCells',
      cells: [],
    }).master
    const k = m.rows[4]!.cells
    expect(k[I]).toBe(100 + 30)
    expect(k[J]).toBe(100 + 30)
  })

  it('只报了一部分的格悬停有缺项原因：备注归类、只报了别的数量档、组里没询、写了「无」；总成行另报的价单独列出', () => {
    const rows = [
      ...parts(),
      row({ 0: 5, 1: B1, 3: 'P-4', 6: 2, [J]: 20 }),
      row({ 0: 6, 1: B1, 3: 'P-4', 6: 5, [I]: 25, [J]: 22 }),
      row({ 0: 7, 1: B1, 3: 'P-5', 6: 1, [H]: 40, [I]: '无', [J]: 40 }),
      row({ 0: 8, 1: B1, 3: 'KIT-1', 6: 1, [I]: 300, 29: 'ZTL:总成单价300为装配费及配件费用' }),
      kitRow('KIT合计：P-1×1 + P-2×2 + P-3×1 + P-4×2 + P-5×1 + P-9×1 + P-6×1[客供]'),
    ]
    const m = applyMasterOp(mkMaster(rows), { kind: 'setCells', cells: [] }).master
    const kit = 8
    expect(m.rows[kit]!.cells[I]).toBe(130)
    expect(m.rows[kit]!.cells[H]).toBe(100 + 50 * 2 + 30 + 40)
    // 零件行：P-2 写「没优势」，P-4（2 件那行）写「只报5件」（只报了更大的档，不能拿来用），P-5 人写的「无」不动
    expect([m.rows[1]!.cells[I], m.rows[4]!.cells[I], m.rows[6]!.cells[I]]).toEqual(['没优势', '只报5件', '无'])
    const info = kitBreakdown(m.rows).get(kit)!
    const ztl = info.cols.find((c) => c.col === I)!
    expect(ztl).toMatchObject({ label: 'ZTL', subtotal: 130, quoted: 2, count: 6 })
    expect(ztl.missing).toEqual([
      { pn: 'P-2', per: 2, reason: '价格没优势', note: '没报，原话「我们价格没有优势，所以没报」' },
      { pn: 'P-4', per: 2, reason: '只报了 5 件档 ¥25' },
      { pn: 'P-5', per: 1, reason: '写了「无」' },
      { pn: 'P-9', per: 1, reason: '这一组没询这个零件' },
    ])
    // HC 缺的只有组里没询的 P-9；H 缺 P-4（没有 H）和 P-9
    expect(info.cols.find((c) => c.col === J)).toMatchObject({ subtotal: 100 + 100 + 30 + 40 + 40, quoted: 5 })
    expect(info.cols.find((c) => c.col === H)!.missing.map((x) => [x.pn, x.reason])).toEqual([
      ['P-4', '各家都没报'],
      ['P-9', '这一组没询这个零件'],
    ])
    expect(info.excluded).toEqual([{ pn: 'P-6', per: 1, tag: '客供' }])
    expect(info.ownRow).toEqual([{ col: I, label: 'ZTL', price: 300, note: '总成单价300为装配费及配件费用' }])
    const tip = kitCellTip(info, I)
    expect(tip).toContain('ZTL 报了 2/6 项，合计 130 只加了报了的；没报的 4 项：')
    expect(tip).toContain('· P-4×2：只报了 5 件档 ¥25')
    expect(tip).toContain('不含：P-6（客供）')
    expect(tip).toContain('总成行另报 ZTL ¥300，没加进合计（总成单价300为装配费及配件费用）')
    // 网页上金额后面加的字：缺几项就写几项；U 跟 H 走；没有明细的列、不是合计的行不加
    expect(kitMissingText(info, I)).toBe('缺四项')
    expect(kitMissingText(info, J)).toBe('缺一项')
    expect(kitMissingText(info, H)).toBe('缺两项')
    expect(kitMissingText(info, U)).toBe('缺两项')
    expect(kitMissingText(info, K)).toBe('')
    expect(kitMissingText(undefined, I)).toBe('')
    // 报全了的列没有明细
    expect(kitBreakdown(applyMasterOp(mkMaster(parts()), { kind: 'setCells', cells: [] }).master.rows).size).toBe(0)
  })

  it('备注按供应商分段取，凯维备注写 SKW 或 KW 都认', () => {
    const ad = 'XH:未税800; ZTL:工装球与支架客户提供；类似的公差按0-0.011MM报价; KW 20261101:做不了这个材料'
    expect(vendorNote(ad, 'ZTL')).toBe('工装球与支架客户提供；类似的公差按0-0.011MM报价')
    expect(vendorNote(ad, 'XH')).toBe('未税800')
    expect(vendorNote(ad, 'SKW')).toBe('做不了这个材料')
    expect(vendorNote(ad, 'HC')).toBe('')
    expect(classifyNote('配件需KVS采购')).toBe('外购/客供')
    expect(classifyNote('中间壁厚太薄了做不了')).toBe('做不了/不报')
    expect(classifyNote('12-10 报价单这一项空着没报价')).toBe('报价单空着')
    expect(classifyNote('交期10天')).toBe('见备注')
  })

  it('零件行没报的格按备注写原因：没优势、外购件、客供、做不了、不报、未报、见备注；人填的字不动，没回价的家不写', () => {
    const B = '20261210 Kit'
    const rows = [
      row({ 0: 1, 1: B, 3: 'A-1', 6: 1, [I]: 10, [J]: 12, [K]: 11 }),
      row({ 0: 2, 1: B, 3: 'A-2', 6: 1, [J]: 5, 29: 'ZTL:标准件外购; KW:客户提供' }),
      row({ 0: 3, 1: B, 3: 'A-3', 6: 1, [J]: 5, 29: 'ZTL:中间壁厚太薄做不了; SKW:不报价' }),
      row({ 0: 4, 1: B, 3: 'A-4', 6: 1, [J]: 5, 29: 'ZTL:交期待定' }),
      row({ 0: 5, 1: B, 3: 'A-5', 6: 1, [J]: 5, [K]: 'TDB' }),
      row({ 0: 6, 1: B, 3: 'A-6', 6: 1, [J]: 5, 29: 'XH:未税100' }),
      row({ 0: 7, 1: B, 3: 'A-7', 6: 1 }),
      row({ 1: B, 3: 'KIT-9', 5: 'KIT TOTAL 套件合计', 6: 1, [AE]: 'KIT合计：A-1×1 + A-2×1 + A-3×1 + A-4×1 + A-5×1 + A-6×1 + A-7×2[外购]' }),
    ]
    const m = applyMasterOp(mkMaster(rows), { kind: 'setCells', cells: [] }).master
    const col = (c: number) => m.rows.slice(1, 7).map((r) => r.cells[c])
    // A-2…A-7 的 ZTL、凯维：按各自备注；没说原因的「未报」；人填的 TDB 不动；A-7 标了 [外购] →「外购件」
    expect(col(I)).toEqual(['外购件', '做不了', '见备注', '未报', '未报', '外购件'])
    expect(col(K)).toEqual(['客供', '不报', '未报', 'TDB', '未报', '外购件'])
    // XH 一项都没报：只有自己备注里说了话的那行写「见备注」，别的不写
    const M = KK_COL.vendorSlotStart + 4
    expect(col(M)).toEqual([null, null, null, null, '见备注', null])
    // WK 一项都没报、也没备注：不写
    expect(col(N)).toEqual([null, null, null, null, null, null])
    // 合计只加报了的
    expect(m.rows[7]!.cells[I]).toBe(10)
    expect(m.rows[7]!.cells[J]).toBe(12 + 5 * 5)
    expect(refreshKitTotals(m).changed).toBe(0)
    // 这家后来不算回过价了（价删了）：原来写的「未报」清掉，备注说了原因的照留
    const cleared = applyMasterOp(m, { kind: 'setCells', cells: [{ row: 0, col: I, value: null }] }).master
    expect(cleared.rows.slice(1, 7).map((r) => r.cells[I])).toEqual(['外购件', '做不了', '见备注', null, null, null])
  })

  it('没有对应的数量档：用这家报过的低一档的价，算已报；只报了更大的档、或说了不报的还是缺', () => {
    const kit = (qty: number) => row({ 1: B1, 3: 'KIT-1', 5: 'KIT TOTAL 套件合计', 6: qty, 30: 'KIT合计：A-1×1 + A-2×2' })
    const rows = [
      row({ 0: 1, 1: B1, 3: 'A-1', 6: 5, [I]: 100, [J]: 90, [H]: 95 }),
      row({ 0: 2, 1: B1, 3: 'A-1', 6: 10, [I]: 80, [J]: 70, [H]: 75 }),
      row({ 0: 3, 1: B1, 3: 'A-1', 6: 30, [I]: 60, [J]: 50, [H]: 55 }),
      row({ 0: 4, 1: B1, 3: 'A-2', 6: 10, [J]: 20, [H]: 20 }),
      row({ 0: 5, 1: B1, 3: 'A-2', 6: 15, [J]: 18, [K]: 9, [H]: 18 }),
      row({ 0: 6, 1: B1, 3: 'A-2', 6: 20, [I]: 15, [H]: 15, 29: 'SKW:没优势' }),
      kit(5), // A-2 要 10 件
      kit(10), // A-2 要 20 件
      kit(30), // A-2 要 60 件：没有这一档的行
    ]
    const m = applyMasterOp(mkMaster(rows), { kind: 'setCells', cells: [] }).master
    // ZTL 只有 20 件档：5 套缺 A-2（不用更大的档）；30 套用 20 件档
    expect([6, 7, 8].map((i) => m.rows[i]!.cells[I])).toEqual([100, 80 + 15 * 2, 60 + 15 * 2])
    // HC 只报 10/15 件：10 套、30 套都用 15 件档
    expect([6, 7, 8].map((i) => m.rows[i]!.cells[J])).toEqual([90 + 20 * 2, 70 + 18 * 2, 50 + 18 * 2])
    // H 按这一档的行；没有这一档的行也用低一档的；U 和 H 用同一行
    expect([6, 7, 8].map((i) => m.rows[i]!.cells[H])).toEqual([95 + 20 * 2, 75 + 15 * 2, 55 + 15 * 2])
    expect(m.rows[8]!.cells[U]).toBe(quoteEaFor(m.rows[2]!.cells).value! + quoteEaFor(m.rows[5]!.cells).value! * 2)
    const infos = kitBreakdown(m.rows)
    expect([6, 7, 8].map((i) => kitMissingText(infos.get(i), I))).toEqual(['缺一项', '', ''])
    expect([6, 7, 8].map((i) => kitMissingText(infos.get(i), J))).toEqual(['', '', ''])
    const tip = kitCellTip(infos.get(7), J)
    expect(tip).toBe('1 项没有对应的数量档，用了低一档的价：\n· A-2×2：要 20 件，用的 15 件档 ¥18')
    // SKW 这一档说了没优势：不拿 15 件档的价顶上
    expect(m.rows[5]!.cells[K]).toBe('没优势')
    expect(m.rows[7]!.cells[K]).toBe(null)
    // 再算一遍不变
    expect(refreshKitTotals(m).changed).toBe(0)
  })

  it('缺几项写成中文数字', () => {
    expect([1, 2, 3, 10, 11, 12, 20, 22].map(missingText)).toEqual([
      '缺一项', '缺两项', '缺三项', '缺十项', '缺十一项', '缺十二项', '缺二十项', '缺二十二项',
    ])
  })
})
