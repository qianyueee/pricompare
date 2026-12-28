import { cleanAmountString } from './clean'
import { pnKey } from './pnKey'

/** 比价页的一行输入 */
export interface NegoInputLine {
  id: number
  pn: string
  qty: number | null
}

/** 粘贴时合并掉的重复零件号 */
export interface NegoPasteMerge {
  pn: string
  /** 保留的数量 */
  kept: number | null
  /** 和保留的不一样、没用上的数量 */
  lost: number[]
}

export interface NegoPasteResult {
  lines: NegoInputLine[]
  /** 只贴了一列编号时：贴的第 k 行现在在哪一行（行 id；重复的编号 = 保留的那一行）。接着贴数量列时按它对位 */
  pnRowIds: number[] | null
  merges: NegoPasteMerge[]
}

const isBlankRow = (r: readonly string[]): boolean => r.every((c) => c.trim() === '')

/**
 * 比价页粘贴（编号格 / 数量格开始的一块）。
 *
 * - 单列：空格照样占一行，后面的不往上挪；编号+数量一起贴时整行空的跳过（两列本来就对得上）。
 * - 同零件号只留先出现的一行（和手输、Ctrl+B 带入同一规则），保留的那行没数量时补上重复行的数量；
 *   合并了哪些、哪些数量没用上在 merges 里，由界面提示。
 * - 先贴编号列、再从同一行贴数量列（行数一样）：按贴编号时的位置对，编号有重复、合并过也不会错位。
 */
export function pasteNegoGrid(
  input: readonly NegoInputLine[],
  start: number,
  col: 'pn' | 'qty',
  grid: readonly (readonly string[])[],
  newLine: () => NegoInputLine,
  lastPnRowIds: readonly number[] | null = null,
): NegoPasteResult {
  const lines = input.map((l) => ({ ...l }))
  const merges = new Map<string, NegoPasteMerge>()
  const noteMerge = (line: NegoInputLine, qty: number | null) => {
    const key = pnKey(line.pn)
    const m = merges.get(key) ?? { pn: line.pn, kept: null, lost: [] }
    if (line.qty === null) line.qty = qty
    else if (qty !== null && qty !== line.qty && !m.lost.includes(qty)) m.lost.push(qty)
    m.kept = line.qty
    merges.set(key, m)
  }

  if (col === 'qty') {
    const qtys = grid.map((r) => cleanAmountString(r[0] ?? ''))
    const byPnPaste = lastPnRowIds !== null && lastPnRowIds.length === grid.length && lastPnRowIds[0] === lines[start]?.id
    if (byPnPaste) {
      const seen = new Set<number>()
      lastPnRowIds.forEach((id, k) => {
        const line = lines.find((l) => l.id === id)
        if (!line) return
        if (seen.has(id)) return noteMerge(line, qtys[k]!)
        seen.add(id)
        line.qty = qtys[k]!
      })
    } else {
      qtys.forEach((q, k) => {
        if (q === null && start + k >= lines.length) return
        while (lines.length <= start + k) lines.push(newLine())
        lines[start + k]!.qty = q
      })
    }
    return { lines: trimEnd(lines), pnRowIds: lastPnRowIds ? [...lastPnRowIds] : null, merges: [...merges.values()] }
  }

  const single = grid.every((r) => r.length <= 1)
  const rows = single ? grid : grid.filter((r) => !isBlankRow(r))
  const ids = rows.map((r, k) => {
    while (lines.length <= start + k) lines.push(newLine())
    const line = lines[start + k]!
    line.pn = (r[0] ?? '').trim()
    if (r.length > 1) line.qty = cleanAmountString(r[1]!)
    return line.id
  })
  // 重复零件号合并到先出现的一行
  const kept = new Map<string, NegoInputLine>()
  const movedTo = new Map<number, number>()
  const out = lines.filter((l) => {
    const key = pnKey(l.pn)
    if (key === '') return true
    const first = kept.get(key)
    if (!first) {
      kept.set(key, l)
      return true
    }
    movedTo.set(l.id, first.id)
    noteMerge(first, l.qty)
    return false
  })
  return {
    lines: trimEnd(out),
    pnRowIds: single ? ids.map((id) => movedTo.get(id) ?? id) : null,
    merges: [...merges.values()],
  }
}

const isEmpty = (l: NegoInputLine | undefined): boolean => l !== undefined && l.pn.trim() === '' && l.qty === null

/** 末尾连着几行空的只留一行 */
function trimEnd(lines: NegoInputLine[]): NegoInputLine[] {
  let n = lines.length
  while (n > 1 && isEmpty(lines[n - 1]) && isEmpty(lines[n - 2])) n--
  return lines.slice(0, n)
}

/** 合并提示的文字；没有合并为 '' */
export function negoMergeText(merges: readonly NegoPasteMerge[]): string {
  if (merges.length === 0) return ''
  const names = merges.slice(0, 3).map((m) => m.pn).join('、') + (merges.length > 3 ? ' 等' : '')
  const lost = merges.filter((m) => m.lost.length > 0)
  const detail = lost.slice(0, 3).map((m) => `${m.pn} 用 ${m.kept}，没用 ${m.lost.join('、')}`).join('；')
  return (
    `有 ${merges.length} 个零件号重复，各合并成一行：${names}` +
    (lost.length > 0 ? `\n数量不一样的只用第一个：${detail}${lost.length > 3 ? ' 等' : ''}` : '')
  )
}
