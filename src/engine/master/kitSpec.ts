import { KK_COL } from '../export/kkLayout'
import type { MasterCell, MasterRow } from './model'

/**
 * 套件合计行（Zane 2026-12-02「一组 kit 或 assembly 的询价，加一行总共加起来的价格」）。
 *
 * 一行 = 一个套件 × 一档套数（G 列 = 几套）。靠 AE 列（Comment 2）认：以「KIT合计」开头，后面写这一套由哪些零件、每套几件组成，
 *   KIT合计：0966628-000×1 + 1012036-000×1 + 1088417-000×2
 * 这行的价格、H、U 都是按同组（B 列相同）里这些零件的行自动算的（见 kitTotal.ts），每次总表有改动都重算；
 * AE 写在格子里，导出成 Excel 再导回来也认得出；改 AE 里的每套用量，合计跟着变。
 *
 * 零件后面可以加标记 [客供] [外购] [不含]（Zane 2026-12-16）：这一项不算进合计、也不算缺项，悬停时注明「不含」，如
 *   KIT合计：0964402-000×1 + 0551100-000×1[客供]
 */
export const KIT_MARK = 'KIT合计'

/** 合计行 F 列的默认描述 */
export const KIT_DESCRIPTION = 'KIT TOTAL 套件合计'

export interface KitMember {
  pn: string
  /** 每套用几件 */
  per: number
  /** [客供] / [外购] / [不含]：不算进合计、不算缺项 */
  tag?: string
}

/** 零件后面能加的标记：不算进合计 */
export const KIT_EXCLUDE_TAGS: readonly string[] = ['客供', '外购', '不含']

const MARK_RE = /^\s*KIT\s*合计\s*[:：]?\s*/i

/** 这一格（AE 列）是不是套件合计的标记 */
export function isKitSpecText(v: MasterCell | undefined): boolean {
  return typeof v === 'string' && MARK_RE.test(v)
}

/** 这一行是不是套件合计行 */
export function isKitTotalCells(cells: readonly MasterCell[]): boolean {
  return isKitSpecText(cells[KK_COL.comment2])
}

export function isKitTotalRow(row: MasterRow): boolean {
  return isKitTotalCells(row.cells)
}

/** 「KIT合计：A×1 + B×2[客供]」→ 零件、每套用量和标记；用量不写按 1；认不出的段跳过 */
export function parseKitSpec(v: MasterCell | undefined): KitMember[] {
  if (!isKitSpecText(v)) return []
  const body = String(v).replace(MARK_RE, '')
  const out: KitMember[] = []
  for (const part of body.split(/[+＋,，;；\n]/)) {
    // 末尾的标记 [客供]（半角、全角方括号和【】都认）
    const tm = part.trim().match(/^(.*?)\s*[[［【]\s*([^\]］】]*?)\s*[\]］】]$/)
    const m = (tm ? tm[1]! : part.trim()).match(/^([A-Za-z0-9][\w.\-/]*?)\s*(?:[×xX*＊]\s*(\d+(?:\.\d+)?))?$/)
    if (!m) continue
    const per = m[2] === undefined ? 1 : Number(m[2])
    if (!Number.isFinite(per) || per <= 0) continue
    const tag = tm ? tm[2]!.replace(/\s+/g, '') : ''
    out.push(KIT_EXCLUDE_TAGS.includes(tag) ? { pn: m[1]!, per, tag } : { pn: m[1]!, per })
  }
  return out
}

/** 零件清单 → AE 列的文字 */
export function formatKitSpec(members: readonly KitMember[]): string {
  return `${KIT_MARK}：${members.map((m) => `${m.pn.trim()}×${m.per}${m.tag && KIT_EXCLUDE_TAGS.includes(m.tag) ? `[${m.tag}]` : ''}`).join(' + ')}`
}
