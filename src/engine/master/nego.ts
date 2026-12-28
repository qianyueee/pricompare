import { KK_COL, KK_VENDOR_COLS } from '../export/kkLayout'
import { cleanAmountString } from './clean'
import { toExcelTsv } from './copy'
import { isKitTotalRow } from './kitSpec'
import { kitBreakdown, type KitRowInfo } from './kitTotal'
import { isDataRow, type MasterCell, type MasterData, type MasterRow } from './model'

/**
 * NEGO 谈判比价（参照用户汇总表的 NEGO sheet）：
 * 选定若干行（零件×数量档），并排各家单价、最低单价、按下单数量算各家总额与最优组合总额，
 * 用于谈"全给某家 vs 最优拆分"的差价。
 */

const VENDOR_SLOTS = KK_VENDOR_COLS.map((v) => v.col)
const SLOT_LABEL = new Map(KK_VENDOR_COLS.map((v) => [v.col, v.header]))

const normPn = (v: MasterCell | string): string => String(v ?? '').trim().toUpperCase()

function cellNum(v: MasterCell | undefined): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  return cleanAmountString(v)
}

function cellStr(v: MasterCell | undefined): string {
  return v === null || v === undefined ? '' : String(v)
}

/** 金额乘积消除二进制浮点噪声（56.7×10 → 567 而非 567.000…01） */
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

export interface PnTier {
  qty: number | null
  rowIndex: number
  excelRow: number
  batch: string
}

/**
 * 某 P/N 在总表里的有效数量档：同一数量多次询价取最靠下（最近）一行；按数量升序。
 * 供界面显示 "几/几/几" 提示。
 */
export function pnTiers(master: MasterData, pn: string): PnTier[] {
  const target = normPn(pn)
  if (!target) return []
  const byQty = new Map<string, PnTier>()
  master.rows.forEach((row, rowIndex) => {
    if (!isDataRow(row)) return
    if (normPn(row.cells[KK_COL.pn]) !== target) return
    const qty = cellNum(row.cells[KK_COL.qty])
    const key = qty === null ? '?' : String(qty)
    // 靠后的行覆盖靠前的（最近一次询价优先）
    byQty.set(key, { qty, rowIndex, excelRow: rowIndex + 2, batch: cellStr(row.cells[KK_COL.name]) })
  })
  return [...byQty.values()].sort((a, b) => (a.qty ?? Infinity) - (b.qty ?? Infinity))
}

export interface NegoLine {
  rowIndex: number
  pn: string
  rev: string
  description: string
  /** 下单数量（可与来源档位不同，总价按它算） */
  qty: number | null
  /** 各供应商价格列（I..N、AG）的单价；TDB/文字/空 → null */
  unit: Record<number, number | null>
  /** 套件合计行：只报了一部分零件的那几家各缺几项（slot → 几项）；别的行没有 */
  missing?: Record<number, number>
}

/** 套件合计行的缺项明细：同一份总表只算一次（比价页每次输入都会重新取行） */
const kitInfoCache = new WeakMap<readonly MasterRow[], Map<number, KitRowInfo>>()

/** 这一行是套件合计行时，各家缺几项；没有缺项或不是合计行 → undefined */
function kitMissingCounts(master: MasterData, rowIndex: number): Record<number, number> | undefined {
  const row = master.rows[rowIndex]
  if (!row || !isKitTotalRow(row)) return undefined
  let infos = kitInfoCache.get(master.rows)
  if (!infos) kitInfoCache.set(master.rows, (infos = kitBreakdown(master.rows)))
  const cols = (infos.get(rowIndex)?.cols ?? []).filter((c) => VENDOR_SLOTS.includes(c.col) && c.missing.length > 0)
  return cols.length > 0 ? Object.fromEntries(cols.map((c) => [c.col, c.missing.length])) : undefined
}

export function buildNegoLine(master: MasterData, rowIndex: number, qtyOverride?: number | null): NegoLine {
  const row = master.rows[rowIndex]
  const cells = row?.cells ?? []
  const unit: Record<number, number | null> = {}
  for (const slot of VENDOR_SLOTS) unit[slot] = cellNum(cells[slot])
  const missing = kitMissingCounts(master, rowIndex)
  return {
    rowIndex,
    pn: cellStr(cells[KK_COL.pn]),
    rev: cellStr(cells[KK_COL.rev]),
    description: cellStr(cells[KK_COL.description]),
    qty: qtyOverride !== undefined ? qtyOverride : cellNum(cells[KK_COL.qty]),
    unit,
    ...(missing ? { missing } : {}),
  }
}

export interface PnResolution {
  /** 该 P/N 在总表的全部数量档（空数组 = 未找到） */
  tiers: PnTier[]
  /** 实际取价的档位（qty 未填或未找到 → null） */
  usedTier: PnTier | null
  /** 解析出的比价行（总价按输入 qty 计算）；无法取价 → null */
  line: NegoLine | null
}

/**
 * 比价页自由输入解析：给定 P/N 与下单数量，找到取价档位。
 * qty 精确命中某档 → 该档；否则按阶梯语义取 ≤qty 的最大档；比最小档还小 → 最小档；
 * qty 未填 → 只返回档位列表（界面在数量格中以 "1/3/6" 占位提示）。
 */
export function resolveNegoInput(master: MasterData, pn: string, qty: number | null): PnResolution {
  const tiers = pnTiers(master, pn)
  if (tiers.length === 0) return { tiers, usedTier: null, line: null }
  if (qty === null) return { tiers, usedTier: null, line: null }
  const numeric = tiers.filter((t): t is PnTier & { qty: number } => t.qty !== null)
  let used: PnTier | null = numeric.find((t) => t.qty === qty) ?? null
  if (!used && numeric.length > 0) {
    const below = numeric.filter((t) => t.qty <= qty)
    used = below.length > 0 ? below[below.length - 1]! : numeric[0]!
  }
  if (!used) used = tiers[0]! // 只有数量为空（'?'）的档
  return { tiers, usedTier: used, line: buildNegoLine(master, used.rowIndex, qty) }
}

/**
 * 比价页「显示所有数量档」：该件总表里的每个数量档各出一行比价行，
 * 数量 = 该档数量（总价按档算），顺序同 tiers（数量升序）。
 */
export function negoTierLines(master: MasterData, tiers: PnTier[]): NegoLine[] {
  return tiers.map((t) => buildNegoLine(master, t.rowIndex))
}

/**
 * 比价页行按零件号合并：同一零件号（忽略大小写/首尾空白）只保留先出现的一行（含其数量），
 * 后面的重复丢弃；零件号为空的行（末尾空行 / 正在输入）原样保留。
 * 粘贴一列、Ctrl+B 选行、手输提交三条入口共用。
 */
export function dedupeNegoLinesByPn<T extends { pn: string; qty: number | null }>(lines: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const l of lines) {
    const key = normPn(l.pn)
    if (key === '') {
      out.push(l)
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    out.push(l)
  }
  return out
}

/**
 * 数量 Tab 继承：上一行输入数量后按 Tab，下一行该零件在总表里**恰有**这个数量档才继承，
 * 否则返回 null（留空让用户手填）。
 */
export function carryQtyFor(master: MasterData, pn: string, carry: number | null): number | null {
  if (carry === null) return null
  return pnTiers(master, pn).some((t) => t.qty === carry) ? carry : null
}

/** 某件总表里的有效数量（数字档，升序；数量为空的档不算） */
export function tierQtys(master: MasterData, pn: string): number[] {
  return pnTiers(master, pn).flatMap((t) => (t.qty === null ? [] : [t.qty]))
}

/**
 * 数量格没填直接按 Tab：取该件在总表里的最小数量档；查不到或只有空数量档 → null（留空）。
 */
export function minQtyFor(master: MasterData, pn: string): number | null {
  return tierQtys(master, pn)[0] ?? null
}

/**
 * 数量格 ↑/↓ 在总表数量档之间切换：↑ 取比当前大的下一档、↓ 取比当前小的上一档，到头停在两端；
 * 没填时取最小档。没有数字档 → null。
 */
export function stepQtyTier(master: MasterData, pn: string, cur: number | null, dir: 1 | -1): number | null {
  const qs = tierQtys(master, pn)
  if (qs.length === 0) return null
  if (cur === null) return qs[0]!
  if (dir > 0) return qs.find((q) => q > cur) ?? qs[qs.length - 1]!
  const below = qs.filter((q) => q < cur)
  return below.length > 0 ? below[below.length - 1]! : qs[0]!
}

export interface NegoVendor {
  slot: number
  label: string
}

export interface NegoSummaryLine extends NegoLine {
  /** 各家最低单价。套件缺了几项的那家不参与，不然缺得越多越「便宜」（Zane 2026-12-28，和汇总页一致）；各家都缺 → null */
  minUnit: number | null
  /** slot → 总价（单价×数量；缺单价或缺数量 → null） */
  totals: Record<number, number | null>
  optimalTotal: number | null
}

export interface NegoSummary {
  vendors: NegoVendor[]
  lines: NegoSummaryLine[]
  perVendor: { slot: number; label: string; sum: number; missing: number }[]
  optimalSum: number
}

export function buildNegoSummary(lines: NegoLine[]): NegoSummary {
  const usedSlots = VENDOR_SLOTS.filter((slot) => lines.some((l) => l.unit[slot] !== null))
  const vendors: NegoVendor[] = usedSlots.map((slot) => ({
    slot,
    label: SLOT_LABEL.get(slot)!,
  }))
  const summaryLines: NegoSummaryLine[] = lines.map((l) => {
    const present = usedSlots.filter((s) => !l.missing?.[s]).map((s) => l.unit[s]).filter((u): u is number => u !== null)
    const minUnit = present.length > 0 ? Math.min(...present) : null
    const totals: Record<number, number | null> = {}
    for (const slot of usedSlots) {
      const u = l.unit[slot]
      totals[slot] = u !== null && l.qty !== null ? round6(u * l.qty) : null
    }
    const optimalTotal = minUnit !== null && l.qty !== null ? round6(minUnit * l.qty) : null
    return { ...l, minUnit, totals, optimalTotal }
  })
  const perVendor = vendors.map(({ slot, label }) => {
    let sum = 0
    let missing = 0
    for (const l of summaryLines) {
      const t = l.totals[slot]
      if (t === null || t === undefined) missing++
      else sum += t
    }
    return { slot, label, sum: round6(sum), missing }
  })
  const optimalSum = round6(summaryLines.reduce((s, l) => s + (l.optimalTotal ?? 0), 0))
  return { vendors, lines: summaryLines, perVendor, optimalSum }
}

/** NEGO sheet 同构布局的 TSV（可直接粘贴进 Excel） */
export function negoToTsv(summary: NegoSummary): string {
  const head = [
    'P/N',
    'Rev',
    'Description',
    "Q'ty",
    ...summary.vendors.map((v) => `${v.label} Unit`),
    'Min',
    ...summary.vendors.map((v) => `${v.label} Total`),
    'Optimal',
  ]
  const rows = summary.lines.map((l) => [
    l.pn,
    l.rev,
    l.description,
    l.qty ?? '',
    ...summary.vendors.map((v) => l.unit[v.slot] ?? ''),
    l.minUnit ?? '',
    ...summary.vendors.map((v) => l.totals[v.slot] ?? ''),
    l.optimalTotal ?? '',
  ])
  const totalRow = [
    'Total', // 粘贴目标 NEGO sheet 为英文表，合计行不用中文
    '',
    '',
    '',
    ...summary.vendors.map(() => ''),
    '',
    ...summary.perVendor.map((v) => v.sum),
    summary.optimalSum,
  ]
  return toExcelTsv([head, ...rows, totalRow])
}
