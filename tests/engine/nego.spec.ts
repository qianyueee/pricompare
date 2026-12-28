import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import {
  KK_COL_COUNT,
  buildNegoLine,
  buildNegoSummary,
  buildNegoWorkbook,
  carryQtyFor,
  dedupeNegoLinesByPn,
  minQtyFor,
  negoNotes,
  negoPriceRows,
  negoTierLines,
  negoToTsv,
  optimalSumOf,
  pnKey,
  pnTiers,
  resolveNegoInput,
  stepQtyTier,
  tierQtys,
} from '@engine/index'
import type { MasterCell, MasterData, MasterRow } from '@engine/index'

function row(vals: Record<number, MasterCell>): MasterRow {
  const cells = Array.from({ length: KK_COL_COUNT }, () => null as MasterCell)
  for (const [k, v] of Object.entries(vals)) cells[Number(k)] = v
  return { cells }
}

const mkMaster = (rows: MasterRow[]): MasterData => ({
  rows,
  sheetName: 'KK询价汇总',
  passthrough: [],
  sourceFileName: null,
  importedAt: null,
})

describe('pnTiers 数量档', () => {
  // 列：1=批次 3=P/N 6=Q'ty 9=HC(J)
  const master = mkMaster([
    row({ 0: 1, 1: 'B1', 3: 'X-1', 6: 1, 9: 100 }),
    row({ 0: 2, 1: 'B1', 3: 'X-1', 6: 3, 9: 90 }),
    row({ 0: 3, 1: 'B2', 3: 'x-1 ', 6: 1, 9: 80 }), // 同数量再询（大小写/空格不同）
    row({ 0: 4, 1: 'B2', 3: 'OTHER', 6: 5, 9: 70 }),
    row({ 0: 5, 1: 'B3', 3: 'X-1', 9: 60 }), // 数量空 → null 档
    row({ 0: 6 }), // 预编号空行不参与
  ])

  it('归一化匹配、同数量取最近一行、按数量升序、空数量排最后', () => {
    const tiers = pnTiers(master, ' x-1')
    expect(tiers.map((t) => t.qty)).toEqual([1, 3, null])
    // qty=1 的两行取最靠下（更近）的 B2 行
    expect(tiers[0]).toMatchObject({ rowIndex: 2, excelRow: 4, batch: 'B2' })
    expect(tiers[1]).toMatchObject({ rowIndex: 1, batch: 'B1' })
  })

  it('查不到与空输入', () => {
    expect(pnTiers(master, 'NOPE')).toEqual([])
    expect(pnTiers(master, '  ')).toEqual([])
  })
})

describe('buildNegoLine 取行', () => {
  const master = mkMaster([
    row({ 3: 'P-1', 4: 'AA', 5: 'PLATE, FX', 6: 5, 8: 56.7, 9: '￥1,360.00', 10: 'TDB' }),
  ])

  it('槽位数值经金额清洗；TDB/空 → null；qty 可覆盖', () => {
    const line = buildNegoLine(master, 0)
    expect(line.pn).toBe('P-1')
    expect(line.rev).toBe('AA')
    expect(line.qty).toBe(5)
    expect(line.unit[8]).toBe(56.7)
    expect(line.unit[9]).toBe(1360) // 文本金额
    expect(line.unit[10]).toBeNull() // TDB
    expect(line.unit[11]).toBeNull() // 空槽
    expect(buildNegoLine(master, 0, 12).qty).toBe(12)
    expect(buildNegoLine(master, 0, null).qty).toBeNull()
  })
})

describe('buildNegoSummary 汇总', () => {
  const master = mkMaster([
    row({ 3: 'A-1', 6: 10, 9: 56.7, 10: 45 }),
    row({ 3: 'A-2', 6: 5, 9: 100 }), // SKW 缺报
  ])
  const summary = buildNegoSummary([buildNegoLine(master, 0), buildNegoLine(master, 1)])

  it('供应商 = 有报价的槽（按列序取表头名）', () => {
    expect(summary.vendors).toEqual([
      { slot: 9, label: 'HC' },
      { slot: 10, label: 'SKW' },
    ])
  })

  it('每行最低单价与总价（含浮点噪声消除）', () => {
    expect(summary.lines[0]).toMatchObject({
      minUnit: 45,
      totals: { 9: 567, 10: 450 }, // 56.7×10 精确为 567
      optimalTotal: 450,
    })
    expect(summary.lines[1]).toMatchObject({
      minUnit: 100,
      totals: { 9: 500, 10: null }, // 100×5
      optimalTotal: 500,
    })
  })

  it('各家合计（缺报行不计入并计数）与最优组合合计', () => {
    expect(summary.perVendor).toEqual([
      { slot: 9, label: 'HC', sum: 1067, missing: 0 }, // 567+500
      { slot: 10, label: 'SKW', sum: 450, missing: 1 },
    ])
    expect(summary.optimalSum).toBe(950) // 450+500
  })

  it('数量为空 → 各总价与最优为 null 并计缺', () => {
    const s = buildNegoSummary([buildNegoLine(master, 0, null)])
    expect(s.lines[0]!.totals[9]).toBeNull()
    expect(s.lines[0]!.optimalTotal).toBeNull()
    expect(s.perVendor.every((v) => v.missing === 1)).toBe(true)
    expect(s.optimalSum).toBe(0)
  })

  it('空面板', () => {
    const s = buildNegoSummary([])
    expect(s.vendors).toEqual([])
    expect(s.lines).toEqual([])
    expect(s.optimalSum).toBe(0)
  })
})

describe('套件合计行：缺了几项的那家不当最低价', () => {
  const master = mkMaster([
    row({ 1: 'K', 3: 'P-1', 6: 1, 8: 100, 9: 120, 12: 90 }),
    row({ 1: 'K', 3: 'P-2', 6: 1, 8: 50, 9: 60 }),
    row({ 1: 'K', 3: 'K-1', 6: 1, 8: 150, 9: 180, 12: 90, 30: 'KIT合计：P-1×1 + P-2×1' }),
    row({ 1: 'K2', 3: 'P-3', 6: 1, 8: 10 }),
    row({ 1: 'K2', 3: 'K-2', 6: 1, 8: 10, 30: 'KIT合计：P-3×1 + P-4×1' }),
  ])

  it('XH 只报了 1 项合计 90 最小，但最低价取报全的 ZTL 150；零件行照旧', () => {
    const s = buildNegoSummary([buildNegoLine(master, 0), buildNegoLine(master, 2)])
    expect(s.lines[0]!.minUnit).toBe(90)
    expect(s.lines[0]!.missing).toBeUndefined()
    expect(s.lines[1]).toMatchObject({ minUnit: 150, optimalTotal: 150, missing: { 12: 1 } })
    expect(s.lines[1]!.totals[12]).toBe(90) // 已报的总价照样显示
  })

  it('各家都缺 → 没有最低价', () => {
    const s = buildNegoSummary([buildNegoLine(master, 4)])
    expect(s.lines[0]).toMatchObject({ minUnit: null, optimalTotal: null, missing: { 8: 1 } })
    expect(s.optimalSum).toBe(0)
  })

  it('导出的比价表：缺项的那家即使和最低价同价也不标绿', async () => {
    const same = mkMaster([
      row({ 1: 'K', 3: 'P-1', 6: 1, 8: 100, 12: 150 }),
      row({ 1: 'K', 3: 'P-2', 6: 1, 8: 50 }),
      row({ 1: 'K', 3: 'K-1', 6: 1, 8: 150, 12: 150, 30: 'KIT合计：P-1×1 + P-2×1' }),
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await buildNegoWorkbook(buildNegoSummary([buildNegoLine(same, 2)])))
    const r = wb.getWorksheet('NEGO')!.getRow(2)
    const fill = (i: number) => (r.getCell(i).fill as { fgColor?: { argb?: string } } | undefined)?.fgColor?.argb
    expect([r.getCell(5).value, r.getCell(6).value]).toEqual([150, 150]) // ZTL、XH
    expect([fill(5), fill(6)]).toEqual(['FFC6EFCE', 'FFFFEB9C']) // 最低价绿、缺项黄
  })

  it('合计：缺项的套件记在 partial；各家都缺的行不算进最优总价，记在 optimalMissing', () => {
    const s = buildNegoSummary([buildNegoLine(master, 2), buildNegoLine(master, 4)])
    expect(s.perVendor).toEqual([
      { slot: 8, label: 'ZTL', sum: 160, missing: 0, partial: 1 },
      { slot: 9, label: 'HC', sum: 180, missing: 1 },
      { slot: 12, label: 'XH', sum: 90, missing: 1, partial: 1 },
    ])
    expect([s.optimalSum, s.optimalMissing, optimalSumOf(s)]).toEqual([150, 1, 150])
    // 一行都没有最优价：不写 0
    expect(optimalSumOf(buildNegoSummary([buildNegoLine(master, 4)]))).toBeNull()
    expect(optimalSumOf(buildNegoSummary([]))).toBe(0)
  })

  it('复制、导出的比价表最后多一列 Note 写明缺项；没有要说明的就没有这一列', async () => {
    const s = buildNegoSummary([buildNegoLine(master, 0), buildNegoLine(master, 2), buildNegoLine(master, 4)])
    const notes = [
      '',
      'Incomplete kit: XH missing 1 part',
      'Incomplete kit: ZTL missing 1 part',
      'Optimal excludes 1 line; ZTL, XH Total includes incomplete kits',
    ]
    const tsv = negoToTsv(s).split('\n').map((l) => l.split('\t'))
    expect(tsv[0]!.slice(-2)).toEqual(['Optimal', 'Note'])
    expect(tsv.slice(1).map((r) => r[r.length - 1])).toEqual(notes)
    expect(new Set(tsv.map((r) => r.length)).size).toBe(1)

    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await buildNegoWorkbook(s))
    const ws = wb.getWorksheet('NEGO')!
    const noteCol = tsv[0]!.length
    expect(ws.getRow(1).getCell(noteCol).value).toBe('Note')
    expect([2, 3, 4, 5].map((r) => ws.getRow(r).getCell(noteCol).value ?? '')).toEqual(notes)
    expect(ws.getRow(5).getCell(noteCol - 1).value).toBe(240) // Total 行的 Optimal 还在原来那列：90 + 150

    expect(negoNotes(buildNegoSummary([buildNegoLine(master, 0)]))).toBeNull()
  })
})

describe('同一零件同一数量多次询价：各家取同 Rev 最近一次的报价', () => {
  // 8=ZTL 9=HC 10=SKW 12=XH
  const at = (m: MasterData, pn: string, qty: number) => resolveNegoInput(m, pn, qty).line!

  it('Consolidated 的行只有凯维价、后来的询价没问凯维：两行的价合起来比', () => {
    const m = mkMaster([
      row({ 1: '22566837', 3: 'C-1', 4: 'AA', 6: 1, 10: 250 }),
      row({ 1: '20261202', 3: 'C-1', 4: 'AA', 6: 1, 8: 1100, 9: 848, 10: '无' }),
    ])
    const l = at(m, 'C-1', 1)
    expect([l.rowIndex, l.unit[8], l.unit[9], l.unit[10]]).toEqual([1, 1100, 848, 250])
    expect(l.older).toEqual({ 10: { rowIndex: 0, batch: '22566837' } })
    expect(buildNegoSummary([l]).lines[0]!.minUnit).toBe(250)
    expect(negoPriceRows(l)).toEqual([0, 1])
    expect(negoTierLines(m, pnTiers(m, 'C-1'))[0]!.unit[10]).toBe(250)
  })

  it('刚建的空行不盖掉以前的价；这家报过几次取最近的', () => {
    const m = mkMaster([
      row({ 1: 'B1', 3: 'E-1', 4: 'AA', 6: 5, 8: 1400, 9: 1519 }),
      row({ 1: 'B2', 3: 'E-1', 6: 5, 8: 1300 }), // Rev 没写：当作同 Rev
      row({ 1: 'B3', 3: 'E-1', 4: 'AA', 6: 5, 9: '未报' }),
    ])
    const l = at(m, 'E-1', 5)
    expect([l.rowIndex, l.unit[8], l.unit[9]]).toEqual([2, 1300, 1519])
    expect(negoPriceRows(l)).toEqual([0, 1]) // 最近那行一个价都没有，总表格式不带它
  })

  it('换了 Rev：旧 Rev 的价不用；「AB（AA）」算 AB', () => {
    const m = mkMaster([
      row({ 3: 'R-1', 4: 'AA', 6: 2, 8: 9800 }),
      row({ 3: 'R-1', 4: 'AB', 6: 2 }),
      row({ 3: 'R-2', 4: 'AB（AA）', 6: 1, 8: 10 }),
      row({ 3: 'R-2', 4: 'AB', 6: 1, 9: 20 }),
    ])
    expect(at(m, 'R-1', 2).unit[8]).toBeNull()
    expect(negoPriceRows(at(m, 'R-1', 2))).toEqual([1])
    expect([at(m, 'R-2', 1).unit[8], at(m, 'R-2', 1).unit[9]]).toEqual([10, 20])
  })

  it('这家后来明确说了不报：以前的价不再用', () => {
    const m = mkMaster([
      row({ 3: 'D-1', 4: 'AA', 6: 1, 9: 337.5, 10: 60, 12: 70 }),
      row({ 3: 'D-1', 4: 'AA', 6: 1, 9: '没优势', 10: '无', 12: '800（100片）' }),
    ])
    const l = at(m, 'D-1', 1)
    expect([l.unit[9], l.unit[10], l.unit[12]]).toEqual([null, 60, null])
  })

  it('套件合计行只用最近那一行，不和以前那套混', () => {
    const m = mkMaster([
      row({ 1: 'K1', 3: 'K-9', 6: 5, 8: 100, 13: 50, 30: 'KIT合计：P-1×1' }),
      row({ 1: 'K2', 3: 'K-9', 6: 5, 8: 200, 30: 'KIT合计：P-1×1 + P-2×1' }),
    ])
    const l = at(m, 'K-9', 5)
    expect([l.unit[8], l.unit[13]]).toEqual([200, null])
    expect(l.older).toBeUndefined()
  })

  it('还没有报价的档：不当最小档，数量不在档上时也不取它；正好填这个数量仍显示没价', () => {
    const m = mkMaster([
      row({ 3: 'T-9', 6: 3 }),
      row({ 3: 'T-9', 6: 4, 9: 40 }),
      row({ 3: 'T-9', 6: 6 }),
    ])
    expect(tierQtys(m, 'T-9')).toEqual([3, 4, 6])
    expect(minQtyFor(m, 'T-9')).toBe(4)
    expect(resolveNegoInput(m, 'T-9', 8).usedTier?.qty).toBe(4)
    expect(resolveNegoInput(m, 'T-9', 6).line!.unit[9]).toBeNull()
  })
})

describe('零件号带版本后缀', () => {
  it('查的时候忽略 _AA、 REV AA、_AA_KT；_NEW 这种名字照旧', () => {
    expect(['0842828-002_AA', ' 0842828-002 rev ab', '0842828-002_AA_KT', '0842828-002'].map(pnKey)).toEqual(
      Array(4).fill('0842828-002'),
    )
    expect(['0280820-000_NEW', 'guide_rod_ft'].map(pnKey)).toEqual(['0280820-000_NEW', 'GUIDE_ROD_FT'])
  })

  it('输入带后缀、总表里带后缀都查得到；Rev 空着时用后缀里的', () => {
    const m = mkMaster([row({ 3: '1330723-000_AA', 6: 1, 9: 5 }), row({ 3: '0842828-002', 4: 'AA', 6: 10, 9: 7 })])
    expect(resolveNegoInput(m, '1330723-000', 1).line).toMatchObject({ rev: 'AA', unit: { 9: 5 } })
    expect(resolveNegoInput(m, '0842828-002_AA', 10).line!.unit[9]).toBe(7)
    expect(dedupeNegoLinesByPn([{ pn: '0842828-002_AA', qty: 1 }, { pn: '0842828-002', qty: 2 }])).toHaveLength(1)
  })
})

describe('resolveNegoInput 自由输入解析（比价页编号+数量格）', () => {
  const master = mkMaster([
    row({ 1: 'B1', 3: 'L-1', 6: 1, 9: 100 }),
    row({ 1: 'B1', 3: 'L-1', 6: 6, 9: 80 }),
    row({ 1: 'B1', 3: 'L-1', 6: 12, 9: 70 }),
  ])

  it('数量未填 → 只回档位列表（数量格 1/6/12 占位提示用），不出价', () => {
    const r = resolveNegoInput(master, 'L-1', null)
    expect(r.tiers.map((t) => t.qty)).toEqual([1, 6, 12])
    expect(r.usedTier).toBeNull()
    expect(r.line).toBeNull()
  })

  it('精确命中档位（编号大小写空格不敏感）', () => {
    const r = resolveNegoInput(master, ' l-1 ', 6)
    expect(r.usedTier?.qty).toBe(6)
    expect(r.line?.unit[9]).toBe(80)
    expect(r.line?.qty).toBe(6)
  })

  it('不在档上 → 阶梯语义取 ≤数量 的最大档，总价仍按输入数量', () => {
    const r = resolveNegoInput(master, 'L-1', 8)
    expect(r.usedTier?.qty).toBe(6)
    expect(r.line?.unit[9]).toBe(80)
    expect(r.line?.qty).toBe(8)
  })

  it('比最小档还小 → 取最小档；未找到编号 → 全空', () => {
    expect(resolveNegoInput(master, 'L-1', 0.5).usedTier?.qty).toBe(1)
    const miss = resolveNegoInput(master, 'NOPE', 5)
    expect(miss.tiers).toEqual([])
    expect(miss.usedTier).toBeNull()
    expect(miss.line).toBeNull()
  })
})

describe('negoTierLines 显示所有数量档', () => {
  // 9=HC(J) 10=SKW(K)
  const master = mkMaster([
    row({ 1: 'B1', 3: 'T-1', 4: 'AA', 6: 6, 9: 80, 10: 75 }),
    row({ 1: 'B1', 3: 'T-1', 4: 'AA', 6: 1, 9: 100, 10: 120 }),
    row({ 1: 'B2', 3: 'T-1', 4: 'AB', 6: 1, 9: 95 }), // 同数量再询：取这一行
    row({ 1: 'B2', 3: 'OTHER', 6: 1, 9: 1 }),
  ])

  it('每档一行，数量取该档、按数量升序，同数量取最近一行', () => {
    const lines = negoTierLines(master, pnTiers(master, 't-1'))
    expect(lines.map((l) => [l.rowIndex, l.qty, l.rev, l.unit[9], l.unit[10]])).toEqual([
      [2, 1, 'AB', 95, null],
      [0, 6, 'AA', 80, 75],
    ])
  })

  it('汇总按各档数量算总价，合计为各档相加', () => {
    const s = buildNegoSummary(negoTierLines(master, pnTiers(master, 'T-1')))
    expect(s.lines.map((l) => [l.minUnit, l.optimalTotal])).toEqual([
      [95, 95],
      [75, 450],
    ])
    expect(s.perVendor).toEqual([
      { slot: 9, label: 'HC', sum: 575, missing: 0 }, // 95×1 + 80×6
      { slot: 10, label: 'SKW', sum: 450, missing: 1 },
    ])
    expect(s.optimalSum).toBe(545)
  })

  it('没找到的编号 → 空', () => {
    expect(negoTierLines(master, pnTiers(master, 'NOPE'))).toEqual([])
  })
})

describe('buildNegoWorkbook 比价表导出（xlsx）', () => {
  it('NEGO 布局 + RMB 表头 + 数量在描述后 + 最低价绿高亮 + 合计行', async () => {
    const master = mkMaster([
      row({ 3: 'A-1', 6: 10, 9: 56.7, 10: 45 }),
      row({ 3: 'A-2', 6: 5, 9: 100 }),
    ])
    const summary = buildNegoSummary([buildNegoLine(master, 0), buildNegoLine(master, 1)])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await buildNegoWorkbook(summary))
    const ws = wb.getWorksheet('NEGO')!
    expect(ws.getRow(1).values).toEqual([
      undefined,
      'P/N',
      'Rev',
      'Description',
      "Q'ty",
      'HC Unit (RMB)',
      'SKW Unit (RMB)',
      'Min (RMB)',
      'HC Total (RMB)',
      'SKW Total (RMB)',
      'Optimal (RMB)',
    ])
    expect(ws.getCell('A2').value).toBe('A-1')
    expect(ws.getCell('D2').value).toBe(10) // 数量在描述后
    expect(ws.getCell('F2').value).toBe(45) // SKW 单价
    expect(ws.getCell('G2').value).toBe(45) // Min
    expect(ws.getCell('J2').value).toBe(450) // Optimal
    expect(ws.getCell('E3').value).toBe(100)
    // 合计行：各家总额 + 最优（表内全英文 → Total）
    expect(ws.getCell('A4').value).toBe('Total')
    expect(ws.getCell('H4').value).toBe(1067)
    expect(ws.getCell('I4').value).toBe(450)
    expect(ws.getCell('J4').value).toBe(950)
    // 本行最低单价绿色填充
    const fill = ws.getCell('F2').fill as { fgColor?: { argb?: string } }
    expect(fill?.fgColor?.argb).toBe('FFC6EFCE')
  })
})

describe('negoToTsv 剪贴板表格', () => {
  it('NEGO 同构布局：表头 / 行 / 合计行', () => {
    const master = mkMaster([
      row({ 3: 'A-1', 6: 10, 9: 56.7, 10: 45 }),
      row({ 3: 'A-2', 6: 5, 9: 100 }),
    ])
    const tsv = negoToTsv(buildNegoSummary([buildNegoLine(master, 0), buildNegoLine(master, 1)]))
    const lines = tsv.split('\n')
    expect(lines[0]).toBe("P/N\tRev\tDescription\tQ'ty\tHC Unit\tSKW Unit\tMin\tHC Total\tSKW Total\tOptimal")
    expect(lines[1]).toBe('A-1\t\t\t10\t56.7\t45\t45\t567\t450\t450')
    expect(lines[2]).toBe('A-2\t\t\t5\t100\t\t100\t500\t\t500')
    expect(lines[3]).toBe('Total\t\t\t\t\t\t\t1067\t450\t950')
  })
})

describe('比价页：同零件号合并与数量 Tab 继承', () => {
  it('dedupeNegoLinesByPn：同零件号只留先出现的一行（忽略大小写/空白），空行保留', () => {
    const out = dedupeNegoLinesByPn([
      { pn: 'A-1', qty: 3 },
      { pn: 'B-2', qty: null },
      { pn: ' a-1 ', qty: 9 },
      { pn: '', qty: null },
      { pn: 'B-2', qty: 5 },
      { pn: '', qty: null },
    ])
    expect(out).toEqual([
      { pn: 'A-1', qty: 3 },
      { pn: 'B-2', qty: null },
      { pn: '', qty: null },
      { pn: '', qty: null },
    ])
  })

  it('carryQtyFor：下一件在总表里恰有该数量档才继承，否则 null', () => {
    const master = mkMaster([
      row({ 3: 'L-1', 6: 1, 9: 10 }),
      row({ 3: 'L-1', 6: 6, 9: 8 }),
      row({ 3: 'M-1', 6: 3, 9: 5 }),
    ])
    expect(carryQtyFor(master, 'L-1', 6)).toBe(6)
    expect(carryQtyFor(master, 'L-1', 3)).toBeNull() // 无 3 档 → 留空手填
    expect(carryQtyFor(master, 'M-1', 3)).toBe(3)
    expect(carryQtyFor(master, 'NOPE', 3)).toBeNull()
    expect(carryQtyFor(master, 'L-1', null)).toBeNull()
  })

  it('minQtyFor：没填直接 Tab 取最小数量档；数量为空的档不算；查不到 → null', () => {
    const master = mkMaster([
      row({ 3: 'L-1', 6: 6, 9: 8 }),
      row({ 3: 'L-1', 6: 3, 9: 9 }),
      row({ 3: 'L-1', 9: 7 }), // 数量空的档
      row({ 3: 'Q-1', 9: 5 }), // 只有数量空的档
    ])
    expect(tierQtys(master, 'l-1 ')).toEqual([3, 6])
    expect(minQtyFor(master, 'L-1')).toBe(3)
    expect(minQtyFor(master, 'Q-1')).toBeNull()
    expect(minQtyFor(master, 'NOPE')).toBeNull()
  })

  it('stepQtyTier：↑ 大一档、↓ 小一档，到头停住；没填取最小档；不在档上就近取', () => {
    const master = mkMaster([
      row({ 3: 'L-1', 6: 1, 9: 10 }),
      row({ 3: 'L-1', 6: 3, 9: 9 }),
      row({ 3: 'L-1', 6: 6, 9: 8 }),
    ])
    expect(stepQtyTier(master, 'L-1', null, 1)).toBe(1)
    expect(stepQtyTier(master, 'L-1', null, -1)).toBe(1)
    expect(stepQtyTier(master, 'L-1', 1, 1)).toBe(3)
    expect(stepQtyTier(master, 'L-1', 3, 1)).toBe(6)
    expect(stepQtyTier(master, 'L-1', 6, 1)).toBe(6)
    expect(stepQtyTier(master, 'L-1', 6, -1)).toBe(3)
    expect(stepQtyTier(master, 'L-1', 1, -1)).toBe(1)
    expect(stepQtyTier(master, 'L-1', 4, 1)).toBe(6)
    expect(stepQtyTier(master, 'L-1', 4, -1)).toBe(3)
    expect(stepQtyTier(master, 'NOPE', null, 1)).toBeNull()
  })
})
