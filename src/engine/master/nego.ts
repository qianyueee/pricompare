import { KK_COL, KK_VENDOR_COLS } from '../export/kkLayout'
import { cleanAmountString } from './clean'
import { toExcelTsv } from './copy'
import { isKitTotalRow } from './kitSpec'
import { kitBreakdown, type KitRowInfo } from './kitTotal'
import { isDataRow, type MasterCell, type MasterData, type MasterRow } from './model'
import { pnKey, pnSuffixRev, revKey } from './pnKey'

/**
 * NEGO 谈判比价（参照用户汇总表的 NEGO sheet）：
 * 选定若干行（零件×数量档），并排各家单价、最低单价、按下单数量算各家总额与最优组合总额，
 * 用于谈"全给某家 vs 最优拆分"的差价。
 */

const VENDOR_SLOTS = KK_VENDOR_COLS.map((v) => v.col)
const SLOT_LABEL = new Map(KK_VENDOR_COLS.map((v) => [v.col, v.header]))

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
  /** 这一档最靠下（最近）的一行：Rev、描述、批次看它 */
  rowIndex: number
  excelRow: number
  batch: string
  /** 这一档的版本（最近一行没写时看上面的行） */
  rev: string
  /** 各家的价取自哪一行（slot → 行）；这家没有可用的报价 → 没有这一项 */
  from: Record<number, number>
}

/** 每个零件号在哪几行：同一份总表只算一次（比价页每次输入都会重新查） */
const pnRowsCache = new WeakMap<readonly MasterRow[], Map<string, number[]>>()

function rowsOfPn(master: MasterData, pn: string): readonly number[] {
  const key = pnKey(pn)
  if (!key) return []
  let index = pnRowsCache.get(master.rows)
  if (!index) {
    index = new Map()
    for (const [i, row] of master.rows.entries()) {
      const k = pnKey(row.cells[KK_COL.pn])
      if (!k || !isDataRow(row)) continue
      const list = index.get(k)
      if (list) list.push(i)
      else index.set(k, [i])
    }
    pnRowsCache.set(master.rows, index)
  }
  return index.get(key) ?? []
}

const rowRev = (row: MasterRow): string => revKey(row.cells[KK_COL.rev]) || pnSuffixRev(row.cells[KK_COL.pn])

/**
 * 价格格里这些字只表示这次没有价（没问这家、还没报、只报了别的档），接着往上找这家更早的报价。
 * 写了别的话（没优势、做不了、按组装件报了、800（100片）…）就是这家最近一次的答复，更早的价不再用
 */
const NO_ANSWER_RE = /^(?:无|未报|见备注|只报.*|TDB|TBD|[/\-—?？]*)$/i

/**
 * 同一零件、同一数量的几行 → 这一档各家用哪一行的价（Zane 2026-12-28）：
 * 每家各取同 Rev 最近一次报的价。只看最靠下的一行会漏价：那一行可能是刚询价、还没人报的预建行，
 * 也可能只有一家的价（Consolidated 表的行只有凯维的价）。Rev 没写的行当作同 Rev。
 * 套件合计行是按自己那一批算好的总价，不和别的行混着取。
 */
function tierPriceRows(master: MasterData, idxs: readonly number[]): { rev: string; from: Record<number, number> } {
  const last = master.rows[idxs[idxs.length - 1]!]!
  const newestFirst = isKitTotalRow(last)
    ? [idxs[idxs.length - 1]!]
    : [...idxs].reverse().filter((i) => !isKitTotalRow(master.rows[i]!))
  const revRow = newestFirst.map((i) => master.rows[i]!).find((r) => rowRev(r) !== '')
  const rev = revRow ? rowRev(revRow) : ''
  const same = newestFirst.filter((i) => ['', rev].includes(rowRev(master.rows[i]!)))
  const from: Record<number, number> = {}
  for (const slot of VENDOR_SLOTS) {
    for (const i of same) {
      const v = master.rows[i]!.cells[slot]
      if (cellNum(v) !== null) {
        from[slot] = i
        break
      }
      if (!NO_ANSWER_RE.test(cellStr(v).trim())) break
    }
  }
  return { rev: revRow ? cellStr(revRow.cells[KK_COL.rev]).trim() || rev : '', from }
}

/**
 * 某 P/N 在总表里的有效数量档：同一数量多次询价算一档，各家的价按 tierPriceRows 取；按数量升序。
 * 供界面显示 "几/几/几" 提示。
 */
export function pnTiers(master: MasterData, pn: string): PnTier[] {
  const byQty = new Map<number | null, number[]>()
  for (const i of rowsOfPn(master, pn)) {
    const qty = cellNum(master.rows[i]!.cells[KK_COL.qty])
    const list = byQty.get(qty)
    if (list) list.push(i)
    else byQty.set(qty, [i])
  }
  return [...byQty.entries()]
    .map(([qty, idxs]) => {
      const rowIndex = idxs[idxs.length - 1]!
      const batch = cellStr(master.rows[rowIndex]!.cells[KK_COL.name])
      return { qty, rowIndex, excelRow: rowIndex + 2, batch, ...tierPriceRows(master, idxs) }
    })
    .sort((a, b) => (a.qty ?? Infinity) - (b.qty ?? Infinity))
}

/** 这一档有没有哪家报了价 */
export const isPricedTier = (t: PnTier): boolean => Object.keys(t.from).length > 0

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
  /** 价不在 rowIndex 那一行、取自更早一次询价的那几家（slot → 哪一行、哪一批） */
  older?: Record<number, { rowIndex: number; batch: string }>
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

/** 总表的一行 → 比价行；给了 tier 时各家的价按这一档的取价行来（可能在更早的行里） */
export function buildNegoLine(
  master: MasterData,
  rowIndex: number,
  qtyOverride?: number | null,
  tier?: PnTier,
): NegoLine {
  const row = master.rows[rowIndex]
  const cells = row?.cells ?? []
  const unit: Record<number, number | null> = {}
  const older: NonNullable<NegoLine['older']> = {}
  for (const slot of VENDOR_SLOTS) {
    const i = tier ? tier.from[slot] : rowIndex
    const src = i === undefined ? undefined : master.rows[i]
    unit[slot] = cellNum(src?.cells[slot])
    if (i !== undefined && i !== rowIndex) older[slot] = { rowIndex: i, batch: cellStr(src!.cells[KK_COL.name]) }
  }
  const missing = kitMissingCounts(master, rowIndex)
  return {
    rowIndex,
    pn: cellStr(cells[KK_COL.pn]),
    rev: cellStr(cells[KK_COL.rev]) || (tier?.rev ?? ''),
    description: cellStr(cells[KK_COL.description]),
    qty: qtyOverride !== undefined ? qtyOverride : cellNum(cells[KK_COL.qty]),
    unit,
    ...(missing ? { missing } : {}),
    ...(Object.keys(older).length > 0 ? { older } : {}),
  }
}

/** 一条比价行的价来自总表哪几行（总表格式的复制、导出用），按原表顺序；一家都没报 → 最近那一行 */
export function negoPriceRows(line: NegoLine): number[] {
  const rows = VENDOR_SLOTS.filter((s) => line.unit[s] !== null && line.unit[s] !== undefined).map(
    (s) => line.older?.[s]?.rowIndex ?? line.rowIndex,
  )
  return rows.length === 0 ? [line.rowIndex] : [...new Set(rows)].sort((a, b) => a - b)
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
 * qty 精确命中某档 → 该档；否则按阶梯语义取 ≤qty 的最大档；比最小档还小 → 最小档（都只在有报价的档里找）；
 * qty 未填 → 只返回档位列表（界面在数量格中以 "1/3/6" 占位提示）。
 */
export function resolveNegoInput(master: MasterData, pn: string, qty: number | null): PnResolution {
  const tiers = pnTiers(master, pn)
  if (tiers.length === 0) return { tiers, usedTier: null, line: null }
  if (qty === null) return { tiers, usedTier: null, line: null }
  const numeric = tiers.filter((t): t is PnTier & { qty: number } => t.qty !== null)
  let used: PnTier | null = numeric.find((t) => t.qty === qty) ?? null
  if (!used && numeric.length > 0) {
    const priced = numeric.filter(isPricedTier)
    const pool = priced.length > 0 ? priced : numeric
    const below = pool.filter((t) => t.qty <= qty)
    used = below.length > 0 ? below[below.length - 1]! : pool[0]!
  }
  if (!used) used = tiers[0]! // 只有数量为空（'?'）的档
  return { tiers, usedTier: used, line: buildNegoLine(master, used.rowIndex, qty, used) }
}

/**
 * 比价页「显示所有数量档」：该件总表里的每个数量档各出一行比价行，
 * 数量 = 该档数量（总价按档算），顺序同 tiers（数量升序）。
 */
export function negoTierLines(master: MasterData, tiers: PnTier[]): NegoLine[] {
  return tiers.map((t) => buildNegoLine(master, t.rowIndex, undefined, t))
}

/**
 * 比价页行按零件号合并：同一零件号（忽略大小写/首尾空白/版本后缀）只保留先出现的一行（含其数量），
 * 后面的重复丢弃；零件号为空的行（末尾空行 / 正在输入）原样保留。
 * Ctrl+B 选行、手输提交用；粘贴见 negoPaste.ts（同一规则，另外提示合并了哪些）。
 */
export function dedupeNegoLinesByPn<T extends { pn: string; qty: number | null }>(lines: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const l of lines) {
    const key = pnKey(l.pn)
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
 * 数量格没填直接按 Tab：取该件在总表里有报价的最小数量档（都还没报价时取最小档）；查不到或只有空数量档 → null（留空）。
 */
export function minQtyFor(master: MasterData, pn: string): number | null {
  const tiers = pnTiers(master, pn).filter((t) => t.qty !== null)
  return (tiers.find(isPricedTier) ?? tiers[0])?.qty ?? null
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
  /** missing = 没报价、没加进 sum 的行数；partial = 加进去了、但只报了一部分零件的套件行数（没有就没有这一项） */
  perVendor: { slot: number; label: string; sum: number; missing: number; partial?: number }[]
  optimalSum: number
  /** 没有最优总价、没加进 optimalSum 的行数（各家都没报，或套件各家都缺项） */
  optimalMissing: number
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
    let partial = 0
    for (const l of summaryLines) {
      const t = l.totals[slot]
      if (t === null || t === undefined) {
        missing++
        continue
      }
      sum += t
      if (l.missing?.[slot]) partial++
    }
    return { slot, label, sum: round6(sum), missing, ...(partial > 0 ? { partial } : {}) }
  })
  const optimalSum = round6(summaryLines.reduce((s, l) => s + (l.optimalTotal ?? 0), 0))
  const optimalMissing = summaryLines.filter((l) => l.optimalTotal === null).length
  return { vendors, lines: summaryLines, perVendor, optimalSum, optimalMissing }
}

/** 一行都没有最优总价时不写 0（0 会让人以为不要钱） */
export const optimalSumOf = (s: NegoSummary): number | null =>
  s.lines.length > 0 && s.optimalMissing === s.lines.length ? null : s.optimalSum

/**
 * 复制 / 导出的比价表最后一列 Note 的内容（表内全英文）：哪家的套件缺几项、哪行没有最优价、合计里少算了什么。
 * 没有要说明的 → null，表里就没有这一列（布局和以前一样）。
 */
export function negoNotes(s: NegoSummary): { lines: string[]; total: string } | null {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
  const lines = s.lines.map((l) => {
    const partial = s.vendors.filter((v) => l.missing?.[v.slot])
    if (partial.length > 0) {
      return `Incomplete kit: ${partial.map((v) => `${v.label} missing ${count(l.missing![v.slot]!, 'part')}`).join(', ')}`
    }
    if (l.minUnit === null) return 'No quote'
    return l.qty === null ? 'No quantity' : ''
  })
  if (lines.every((t) => t === '')) return null
  const partial = s.perVendor.filter((v) => v.partial)
  const total = [
    s.optimalMissing > 0 ? `Optimal excludes ${count(s.optimalMissing, 'line')}` : '',
    partial.length > 0 ? `${partial.map((v) => v.label).join(', ')} Total includes incomplete kits` : '',
  ].filter(Boolean)
  return { lines, total: total.join('; ') }
}

/** NEGO sheet 同构布局的 TSV（可直接粘贴进 Excel） */
export function negoToTsv(summary: NegoSummary): string {
  const notes = negoNotes(summary)
  const head = [
    'P/N',
    'Rev',
    'Description',
    "Q'ty",
    ...summary.vendors.map((v) => `${v.label} Unit`),
    'Min',
    ...summary.vendors.map((v) => `${v.label} Total`),
    'Optimal',
    ...(notes ? ['Note'] : []),
  ]
  const rows = summary.lines.map((l, i) => [
    l.pn,
    l.rev,
    l.description,
    l.qty ?? '',
    ...summary.vendors.map((v) => l.unit[v.slot] ?? ''),
    l.minUnit ?? '',
    ...summary.vendors.map((v) => l.totals[v.slot] ?? ''),
    l.optimalTotal ?? '',
    ...(notes ? [notes.lines[i]] : []),
  ])
  const totalRow = [
    'Total', // 粘贴目标 NEGO sheet 为英文表，合计行不用中文
    '',
    '',
    '',
    ...summary.vendors.map(() => ''),
    '',
    ...summary.perVendor.map((v) => v.sum),
    optimalSumOf(summary) ?? '',
    ...(notes ? [notes.total] : []),
  ]
  return toExcelTsv([head, ...rows, totalRow])
}
