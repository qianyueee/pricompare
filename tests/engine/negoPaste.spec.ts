import { describe, expect, it } from 'vitest'
import { negoMergeText, parsePastedGrid, pasteNegoGrid, toExcelTsv, type NegoInputLine } from '@engine/index'

let seq = 0
const mk = (pn = '', qty: number | null = null): NegoInputLine => ({ id: ++seq, pn, qty })
const newLine = () => mk()
const show = (lines: readonly NegoInputLine[]) => lines.map((l) => [l.pn, l.qty])
const col = (...v: string[]) => v.map((x) => [x])

describe('parsePastedGrid', () => {
  it('中间的空行保留，末尾只去掉 Excel 带的那一个换行', () => {
    expect(parsePastedGrid('10\r\n\r\n5\r\n15\r\n')).toEqual(col('10', '', '5', '15'))
    expect(parsePastedGrid('\n5\n')).toEqual(col('', '5'))
    expect(parsePastedGrid('10\n\n\n')).toEqual(col('10', '', ''))
    expect(parsePastedGrid('A-1')).toEqual([['A-1']])
    expect(parsePastedGrid('A-1\t5\t\nB-2\t\t6')).toEqual([['A-1', '5', ''], ['B-2', '', '6']])
  })

  it('格内有换行、双引号的格子不拆行，和复制出去的写法对得上', () => {
    const rows = [['A-1', 'ASSY, PAN\nMOH', '5'], ['B-2', '"x" 3', '6']]
    expect(parsePastedGrid(toExcelTsv(rows))).toEqual(rows)
    expect(parsePastedGrid('3" PLATE\t1')).toEqual([['3" PLATE', '1']])
  })
})

describe('pasteNegoGrid', () => {
  it('单独贴数量列：空格占一行，后面的不错位', () => {
    const lines = [mk('A'), mk('B', 9), mk('C'), mk('D'), mk()]
    const r = pasteNegoGrid(lines, 0, 'qty', col('10', '', '5', '15'), newLine)
    expect(show(r.lines)).toEqual([['A', 10], ['B', null], ['C', 5], ['D', 15], ['', null]])
  })

  it('先贴有重复的编号列、再贴数量列：按贴编号时的位置对；数量不一样的提示', () => {
    const p = pasteNegoGrid([mk()], 0, 'pn', col('A', 'B', 'a ', 'C'), newLine)
    expect(show(p.lines)).toEqual([['A', null], ['B', null], ['C', null]])
    expect(p.merges).toEqual([{ pn: 'A', kept: null, lost: [] }])
    const q = pasteNegoGrid(p.lines, 0, 'qty', col('10', '15', '20', '5'), newLine, p.pnRowIds)
    expect(show(q.lines)).toEqual([['A', 10], ['B', 15], ['C', 5]])
    expect(q.merges).toEqual([{ pn: 'A', kept: 10, lost: [20] }])
    expect(negoMergeText(q.merges)).toBe('有 1 个零件号重复，各合并成一行：A\n数量不一样的只用第一个：A 用 10，没用 20')
  })

  it('编号列中间有空行也照样占一行，数量跟着对上', () => {
    const p = pasteNegoGrid([mk()], 0, 'pn', col('A', '', 'B'), newLine)
    expect(show(p.lines)).toEqual([['A', null], ['', null], ['B', null]])
    const q = pasteNegoGrid(p.lines, 0, 'qty', col('1', '', '3'), newLine, p.pnRowIds)
    expect(show(q.lines)).toEqual([['A', 1], ['', null], ['B', 3]])
  })

  it('行数或起始行和贴编号那次不一样：按当前的行顺着填', () => {
    const p = pasteNegoGrid([mk()], 0, 'pn', col('A', 'B', 'A', 'C'), newLine)
    expect(show(pasteNegoGrid(p.lines, 0, 'qty', col('1', '2', '3'), newLine, p.pnRowIds).lines)).toEqual([['A', 1], ['B', 2], ['C', 3]])
    expect(show(pasteNegoGrid(p.lines, 1, 'qty', col('2', '3'), newLine, p.pnRowIds).lines)).toEqual([['A', null], ['B', 2], ['C', 3]])
  })

  it('编号+数量两列：整行空的跳过；重复的留第一行，那行没数量时补上', () => {
    const r = pasteNegoGrid([mk('A'), mk()], 1, 'pn', [['B', '1'], ['', ''], ['A', '7'], ['B', '2'], ['B', '1']], newLine)
    expect(show(r.lines)).toEqual([['A', 7], ['B', 1]])
    expect(r.merges).toEqual([{ pn: 'A', kept: 7, lost: [] }, { pn: 'B', kept: 1, lost: [2] }])
    expect(r.pnRowIds).toBeNull()
  })

  it('不改传进来的行；没有重复就没有提示', () => {
    const lines = [mk('A', 1), mk()]
    const r = pasteNegoGrid(lines, 1, 'pn', [['B', '2']], newLine)
    expect(show(lines)).toEqual([['A', 1], ['', null]])
    expect([show(r.lines), negoMergeText(r.merges)]).toEqual([[['A', 1], ['B', 2]], ''])
  })
})
