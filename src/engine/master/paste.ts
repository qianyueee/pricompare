/** 一格：双引号包起来的（格内有换行时 Excel 这样写）算一格，否则到下一个制表符或换行为止 */
const CELL_RE = /"((?:[^"]|"")*)"(?=[\t\n]|$)|[^\t\n]*/y

/**
 * 从 Excel 粘贴的文本 → 二维格子（toExcelTsv 的反过程）。
 * 空行照样占一行：单独贴一列数量时中间的空格不能跳过，不然后面的数量全往上错一行。
 * Excel 复制时末尾总带一个换行，只去掉这一个。
 */
export function parsePastedGrid(text: string): string[][] {
  const src = text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  const rows: string[][] = [[]]
  let at = 0
  for (;;) {
    CELL_RE.lastIndex = at
    const m = CELL_RE.exec(src)!
    rows[rows.length - 1]!.push(m[1] === undefined ? m[0] : m[1].replace(/""/g, '"'))
    at += m[0].length
    if (at >= src.length) return rows
    if (src[at] === '\n') rows.push([])
    at++
  }
}
