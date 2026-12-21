import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  KK_COL_COUNT,
  cellRangesToClipboard,
  cellsToClipboard,
  hiddenColsFor,
  isDataRow,
  masterRowsToClipboard,
  type CopyPayload,
  type MasterRow,
} from '@engine/index'
import type { PoTagEntry } from '@shared/serverApi'
import { api } from '../api'
import FileChip from '../components/FileChip'
import MasterTable, { type CellRange, type ScrollTarget } from '../components/MasterTable'
import { todayBatch, useSession } from '../store/session'
import { copyTable } from '../utils/clipboard'
import {
  consBatchOf,
  consFilterValue,
  consolidatedView,
  consTables,
  filterLabel,
  isConsolidatedBatch,
} from '../utils/consolidated'
import { buildPoTagIndex, poTagsText } from '../utils/poTags'
import { displayOrder, type RowOrder } from '../utils/rowOrder'

const ALL_EDIT_COLS = Array.from({ length: KK_COL_COUNT - 1 }, (_, i) => i + 1) // B..AH（A 列序号不参与清空）

/** 没框格区时统一用这一个空数组（引用不变，表格不用重画） */
const NO_RANGES: readonly CellRange[] = []

/** 没有标黄的行时统一用这一个空集合 */
const NO_MARKS: ReadonlySet<number> = new Set()

/** 已下 PO 的数据多久重新取一次（Mac 上每小时更新） */
const PO_TAGS_REFRESH_MS = 10 * 60 * 1000

/** 批次下拉列出的最近批次数 */
const BATCH_OPTIONS = 60

/** 双击批次格进入整批时记下的：从哪来（返回时恢复）、哪几行标黄 */
interface BatchJump {
  /** 下拉的值：批次名，或 Consolidated 视图（cons: 前缀） */
  batch: string
  /** 进来前的搜索词、批次筛选 */
  prevSearch: string
  prevBatch: string
  /** 刚才搜到的、属于这一批的行（原表行号）：整批里标黄 */
  marks: ReadonlySet<number>
  /** 双击的那一行：进来、返回时都滚到它 */
  row: number
}

const batchOf = (row: MasterRow | undefined) => String(row?.cells[1] ?? '').trim()

/** 搜索框比对的内容：P/N、描述、批次、报价单号，还有批次后面标的 PO 号 */
const searchHay = (row: MasterRow, poTag = '') =>
  `${row.cells[3] ?? ''} ${row.cells[5] ?? ''} ${row.cells[1] ?? ''} ${row.cells[21] ?? ''} ${poTag}`.toLowerCase()

/** 框选的几块格区按行展开：落在任一块里的行（按显示顺序），带上这一行所在各块的列区间 */
function rangeRows(ranges: readonly CellRange[], vis: readonly { row: MasterRow; index: number }[]) {
  const spans = new Map<number, [number, number][]>()
  for (const r of ranges) {
    for (let v = r.v1; v <= r.v2; v++) {
      if (!vis[v]) continue
      const list = spans.get(v)
      if (list) list.push([r.c1, r.c2])
      else spans.set(v, [[r.c1, r.c2]])
    }
  }
  return [...spans.keys()]
    .sort((a, b) => a - b)
    .map((v) => ({ index: vis[v]!.index, cells: vis[v]!.row.cells, spans: spans.get(v)! }))
}

export default function MainPage() {
  const files = useSession((s) => s.files)
  const master = useSession((s) => s.master)
  const masterDirty = useSession((s) => s.masterDirty)
  const importing = useSession((s) => s.importing)
  const exporting = useSession((s) => s.exporting)
  const addFiles = useSession((s) => s.addFiles)
  const exportMaster = useSession((s) => s.exportMaster)
  const exportMasterRows = useSession((s) => s.exportMasterRows)
  const openNego = useSession((s) => s.openNego)
  const deleteRowsAction = useSession((s) => s.deleteRows)
  const clearCellsAction = useSession((s) => s.clearCells)
  const undoMasterEdit = useSession((s) => s.undoMasterEdit)
  const undo = useSession((s) => s.undo)
  const showToast = useSession((s) => s.showToast)
  const ready = useSession((s) => s.ready)
  const readOnly = useSession((s) => s.role !== 'editor')
  const hiddenCols = hiddenColsFor(readOnly) // U 列对客价谁都不显示；只读账号再藏 O、P、Q、S
  const inputRef = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState('')
  const [batchFilter, setBatchFilter] = useState('')
  const [showEmpty, setShowEmpty] = useState(false)
  // 排列：同一零件的不同数量相邻（默认，和原来一样）/ 每批里相同数量档相邻（Zane 2026-12-18）；刷新页面回到默认
  const [rowOrder, setRowOrder] = useState<RowOrder>('part')
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [selCols, setSelCols] = useState<Set<number>>(() => new Set())
  const [selRanges, setSelRanges] = useState<readonly CellRange[]>(NO_RANGES)
  const [batchJump, setBatchJump] = useState<BatchJump | null>(null)
  const [scrollTo, setScrollTo] = useState<ScrollTarget | null>(null)

  const rows = master?.rows ?? []
  const dataCount = useMemo(() => rows.filter(isDataRow).length, [rows])

  // 已下给供应商的 PO（zill@ 里的发单信，Mac 上每小时整理）：按料号对回批次，标在批次后面（Zane 2026-12-21）
  const [poEntries, setPoEntries] = useState<readonly PoTagEntry[]>([])
  useEffect(() => {
    const get = api.server?.getPoTags
    if (!get) return
    let alive = true
    const load = () =>
      get()
        .then((f) => {
          if (alive) setPoEntries(Array.isArray(f?.pos) ? f.pos : [])
        })
        .catch(() => {}) // 取不到就不标，不影响别的
    void load()
    const timer = setInterval(load, PO_TAGS_REFRESH_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])
  const poIndex = useMemo(() => buildPoTagIndex(rows, poEntries), [rows, poEntries])
  const poTagByRow = useMemo(() => {
    const m = new Map<number, string>()
    for (const [i, tags] of poIndex.byRow) m.set(i, poTagsText(tags))
    return m
  }, [poIndex])
  /** 批次名后面带上这一批已下的 PO（下拉、整批提示用） */
  const batchLabel = useCallback(
    (b: string) => {
      const t = poTagsText(poIndex.byBatch.get(b))
      return t ? `${b} ${t}` : b
    },
    [poIndex],
  )

  // 汇总整表更换或行数变化（并入/删行）时行号含义改变，清空全部选区
  const importedAt = master?.importedAt
  const rowCount = rows.length
  useEffect(() => {
    setSelected(new Set())
    setSelCols(new Set())
    setSelRanges(NO_RANGES)
  }, [importedAt, rowCount])

  // 筛选/搜索改变可见顺序 → 格区（按可见位置记录）作废
  useEffect(() => {
    setSelRanges(NO_RANGES)
  }, [search, batchFilter, showEmpty, rowOrder])

  // 三种选区互斥：行 / 列 / 格区
  const toggleRow = useCallback((rowIndex: number) => {
    setSelCols(new Set())
    setSelRanges(NO_RANGES)
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(rowIndex)) next.delete(rowIndex)
      else next.add(rowIndex)
      return next
    })
  }, [])

  const clearSelection = useCallback(() => {
    setSelected(new Set())
    setSelCols(new Set())
    setSelRanges(NO_RANGES)
  }, [])

  const toggleCol = useCallback((col: number) => {
    setSelected(new Set())
    setSelRanges(NO_RANGES)
    setSelCols((prev) => {
      const next = new Set(prev)
      if (next.has(col)) next.delete(col)
      else next.add(col)
      return next
    })
  }, [])

  // 拖选行/列：加在按下时已选的上面，再拖另一段不取消前面选的（取消用单击、Esc 或 ✕）
  const colDrag = useCallback((c1: number, c2: number, base: ReadonlySet<number>) => {
    setSelected(new Set())
    setSelRanges(NO_RANGES)
    const next = new Set<number>(base)
    for (let c = Math.max(1, c1); c <= c2; c++) next.add(c)
    setSelCols(next)
  }, [])

  // 框格区也一样：再框一块接着加（分几段框同一列，复制出来上下接成一列）
  const rangeDrag = useCallback((r: CellRange, base: readonly CellRange[]) => {
    setSelected(new Set())
    setSelCols(new Set())
    setSelRanges([...base, r])
  }, [])

  // Ctrl/Cmd+B：带选中行进入 NEGO 比价页（页已开时忽略）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'b') return
      const s = useSession.getState()
      if (s.negoOpen || !s.master) return
      e.preventDefault()
      openNego([...selected])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, openNego])

  const batches = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (let i = rows.length - 1; i >= 0; i--) {
      const b = String(rows[i]!.cells[1] ?? '').trim()
      if (b && !seen.has(b)) {
        seen.add(b)
        out.push(b) // 最新批次在前
      }
    }
    return out
  }, [rows])

  // Consolidated PO 表（AE 列或组名以 Consolidated 开头的行）单独列在「全部批次」下面，选中看表里零件 + 各批询价
  const consBatches = useMemo(() => consTables(rows), [rows])
  const plainBatches = useMemo(() => batches.filter((b) => !isConsolidatedBatch(b)).slice(0, BATCH_OPTIONS), [batches])
  const consBatch = consBatchOf(batchFilter)

  const consView = useMemo(() => {
    if (consBatch === null) return null
    const q = search.trim().toLowerCase()
    return consolidatedView(rows, consBatch, (row) => !q || searchHay(row).includes(q))
  }, [rows, consBatch, search])

  const visible = useMemo(() => {
    if (consView) return consView.items
    const q = search.trim().toLowerCase()
    const filtered = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row, index }) => {
        if (!showEmpty && !isDataRow(row)) return false
        if (batchFilter && String(row.cells[1] ?? '').trim() !== batchFilter) return false
        if (q && !searchHay(row, poTagByRow.get(index)).includes(q)) return false
        return true
      })
    // 显示时最新批次在最上（按批次块倒序）；批次内部按排列方式：原顺序（同零件相邻）或按数量档。导出仍按原表顺序
    return displayOrder(filtered, rowOrder)
  }, [rows, search, batchFilter, showEmpty, consView, rowOrder, poTagByRow])

  // 事件回调里取最新可见序列（拖选/复制/清空都按显示顺序换算）
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  // 双击 B 列批次格：清掉搜索、只看这一批的全部行；刚才搜到的这一批的行标黄，滚到双击的那一行
  const openBatch = useCallback(
    (rowIndex: number) => {
      const batch = batchOf(rows[rowIndex])
      // 双击 Consolidated 组的批次格：进 Consolidated 视图（表里零件 + 各批询价）
      const target = batch && isConsolidatedBatch(batch) ? consFilterValue(batch) : batch
      if (!batch || (batchFilter === target && !search.trim())) return // 已经在看整批
      const marks = new Set<number>(
        search.trim()
          ? // 按总表里的批次比（Consolidated 视图里询价行的批次列显示的是 PO 号）
            visibleRef.current.filter((it) => batchOf(rows[it.index]) === batch).map((it) => it.index)
          : [rowIndex],
      )
      setBatchJump({ batch: target, prevSearch: search, prevBatch: batchFilter, marks, row: rowIndex })
      setSearch('')
      setBatchFilter(target)
      setScrollTo({ index: rowIndex, seq: Date.now() })
    },
    [rows, search, batchFilter],
  )

  // 「← 返回」：回到双击前的搜索结果 / 批次筛选，还停在那一行
  const leaveBatch = useCallback(() => {
    if (!batchJump) return
    setSearch(batchJump.prevSearch)
    setBatchFilter(batchJump.prevBatch)
    setBatchJump(null)
    setScrollTo({ index: batchJump.row, seq: Date.now() })
  }, [batchJump])

  // 手动改了批次筛选或搜索就不算在「整批」里了：标黄和返回一起取消
  const inBatchJump = batchJump !== null && batchFilter === batchJump.batch && search === ''
  // Consolidated 视图里组自己的行（PO 行）标黄，和后面各批的询价行分开
  const marks = inBatchJump ? batchJump.marks : consView ? consView.poRows : NO_MARKS

  const rowDrag = useCallback((vFrom: number, vTo: number, base: ReadonlySet<number>) => {
    setSelCols(new Set())
    setSelRanges(NO_RANGES)
    const [a, b] = vFrom <= vTo ? [vFrom, vTo] : [vTo, vFrom]
    const next = new Set<number>(base)
    for (const it of visibleRef.current.slice(a, b + 1)) next.add(it.index)
    setSelected(next)
  }, [])

  const selKind = selected.size > 0 ? 'rows' : selCols.size > 0 ? 'cols' : selRanges.length > 0 ? 'range' : null

  const copySelection = useCallback(async () => {
    const vis = visibleRef.current
    // 隐藏列（只读账号的 O、P、Q、S）夹在选中列中间时照样占一列、内容留空，贴进汇总表 Excel 时列对得上；
    // U 列对客价按 H 列和清洗等级现算。剪贴板里同时有纯文本和带汇总表格式（蓝白隔行）的 HTML
    let payload: CopyPayload
    let desc = ''
    if (selected.size > 0) {
      const picked = vis.filter((it) => selected.has(it.index))
      payload = masterRowsToClipboard(picked.map((it) => it.row), hiddenCols)
      desc = `${picked.length} 行（从 B 列批次起）`
    } else if (selCols.size > 0) {
      payload = cellsToClipboard(vis.map((it) => it.row.cells), (c) => selCols.has(c), hiddenCols)
      const shown = [...selCols].filter((c) => !hiddenCols.has(c)).length
      desc = `${shown} 列（${vis.length} 行）`
    } else if (selRanges.length > 0) {
      const picked = rangeRows(selRanges, vis)
      payload = cellRangesToClipboard(picked, hiddenCols)
      const one = selRanges.length === 1 ? selRanges[0]! : null
      desc = one
        ? `${one.v2 - one.v1 + 1}×${one.c2 - one.c1 + 1} 格`
        : `${selRanges.length} 块格区（${picked.length} 行）`
    } else return
    const ok = await copyTable(payload)
    showToast({ message: ok ? `已复制 ${desc}，可直接粘贴进 Excel` : '复制失败，请重试' })
  }, [selected, selCols, selRanges, showToast, hiddenCols])

  const clearSelectionCells = useCallback(() => {
    const vis = visibleRef.current
    if (selected.size > 0) {
      clearCellsAction([...selected].map((rowIndex) => ({ rowIndex, cols: ALL_EDIT_COLS })))
    } else if (selCols.size > 0) {
      const cols = [...selCols]
      clearCellsAction(vis.map((it) => ({ rowIndex: it.index, cols })))
    } else if (selRanges.length > 0) {
      clearCellsAction(
        rangeRows(selRanges, vis).map((r) => {
          const cols = new Set<number>()
          for (const [a, b] of r.spans) for (let c = Math.max(1, a); c <= b; c++) cols.add(c)
          return { rowIndex: r.index, cols: [...cols].sort((x, y) => x - y) }
        }),
      )
    }
  }, [selected, selCols, selRanges, clearCellsAction])

  const deleteSelectedRows = useCallback(() => {
    if (selected.size > 0) deleteRowsAction([...selected])
  }, [selected, deleteRowsAction])

  // 只导出选中的行：和「导出汇总表」同样的列和样式，按原表顺序；
  // U 列 Quote (EA) 写成按 H 列 ÷6.7 × 清洗等级系数算美元报价的公式（和比价页总表格式导出一样）
  const exportSelectedRows = useCallback(() => {
    if (selected.size === 0) return
    const rowIdxs = [...selected].sort((a, b) => a - b)
    void exportMasterRows(rowIdxs, `KK询价汇总表${todayBatch()}_选中${rowIdxs.length}行`, { quoteEaFormula: true })
  }, [selected, exportMasterRows])

  // Ctrl+C 复制选区 / Delete 清空内容 / Ctrl+Z 撤销 / Esc 取消全部选中（输入框聚焦、比价页或弹窗打开时不抢）
  useEffect(() => {
    const isTyping = () => {
      const el = document.activeElement
      return (
        el instanceof HTMLElement &&
        (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
      )
    }
    const onKey = (e: KeyboardEvent) => {
      if (useSession.getState().negoOpen || isTyping()) return
      const mod = e.ctrlKey || e.metaKey
      if (e.key === 'Escape') {
        // 比价页按 Esc 返回时会先处理掉这次按键（defaultPrevented），返回后选中的行照旧保留
        const st = useSession.getState()
        if (!e.defaultPrevented && selKind && !st.pendingMaster && !st.activeMappingFileId) {
          e.preventDefault()
          clearSelection()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'z') {
        if (useSession.getState().undo) {
          e.preventDefault()
          undoMasterEdit()
        }
        return
      }
      if (mod && e.key.toLowerCase() === 'c') {
        // 格子里拖选/双击选中了文字：交给浏览器复制这段文字（不管有没有选行/列/格区）
        const text = window.getSelection()?.toString().trim() ?? ''
        if (text) {
          showToast({ message: `已复制文字「${text.length > 40 ? `${text.slice(0, 40)}…` : text}」` })
          return
        }
        if (selKind) {
          e.preventDefault()
          void copySelection()
        }
        return
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !mod && selKind && !readOnly) {
        e.preventDefault()
        clearSelectionCells()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selKind, copySelection, clearSelectionCells, clearSelection, undoMasterEdit, readOnly, showToast])

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="text-base font-bold">询价汇总</h1>
        {!ready ? null : readOnly ? (
          <span
            data-testid="read-only-badge"
            title="可以查看、比价、复制和导出汇总表，不能修改"
            className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-500"
          >
            只读
          </span>
        ) : (
          <button
            type="button"
            data-testid="add-files-btn"
            onClick={() => inputRef.current?.click()}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-blue-700"
          >
            {importing ? '解析中…' : '＋ 导入（报价 / 汇总表）'}
          </button>
        )}
        <input
          ref={inputRef}
          data-testid="file-input"
          type="file"
          multiple
          accept=".xlsx,.xlsm,.xls,.csv"
          className="hidden"
          onChange={(e) => {
            const list = [...(e.target.files ?? [])]
            if (list.length > 0) void addFiles(list)
            e.target.value = ''
          }}
        />
        <button
          type="button"
          data-testid="export-master-btn"
          disabled={!master || exporting}
          onClick={() => void exportMaster()}
          className="rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-green-700 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {exporting ? '导出中…' : '导出汇总表'}
          {masterDirty && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-300" title="有未导出的更改" />}
        </button>
        <button
          type="button"
          data-testid="nego-btn"
          disabled={!master}
          onClick={() => openNego([...selected])}
          title="选中若干行后进入 NEGO 比价（快捷键 Ctrl+B）；不选行则打开空面板按 P/N 添加"
          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          比价 <span className="ml-1 rounded bg-indigo-500 px-1 py-0.5 text-[10px]">Ctrl+B</span>
        </button>
        {master && (
          <span className="text-xs text-slate-400">
            {master.sourceFileName ?? '新建汇总'} · {dataCount} 行数据 · {batches.length} 个批次
            {masterDirty && <span className="text-amber-600">（有未导出更改）</span>}
          </span>
        )}
        {files.map((f) => (
          <FileChip key={f.id} file={f} />
        ))}
        <div className="flex-1" />
        {inBatchJump && (
          <span
            data-testid="batch-jump"
            className="flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 py-0.5 pr-0.5 pl-2.5 text-xs text-amber-800"
          >
            {consBatchOf(batchJump.batch) !== null ? '' : '整批 '}
            {consBatchOf(batchJump.batch) !== null ? filterLabel(batchJump.batch) : batchLabel(batchJump.batch)}
            {batchJump.prevSearch.trim() && <span className="text-amber-600">· 黄底是刚才搜到的</span>}
            <button
              type="button"
              data-testid="batch-jump-back"
              onClick={leaveBatch}
              title="回到双击批次之前的搜索结果"
              className="rounded-full border border-amber-300 bg-white px-2 py-0.5 text-amber-700 hover:bg-amber-100"
            >
              {batchJump.prevSearch.trim()
                ? `← 返回搜索「${batchJump.prevSearch.trim()}」`
                : batchJump.prevBatch
                  ? `← 返回 ${filterLabel(batchJump.prevBatch)}`
                  : '← 返回全部批次'}
            </button>
          </span>
        )}
        {consView && consBatch !== null && !inBatchJump && (
          <span
            data-testid="cons-summary"
            title="黄底是 Consolidated 表里的行（K 列 SKW 是表里的凯维价）；每行下面跟着同一 P/N 在各批询价里的行，批次列也显示 PO 号（鼠标停在上面能看到原来的询价批次，双击打开那一批）"
            className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs text-amber-800"
          >
            {consView.parts} 个零件，{consView.quoted} 个有询价 · 黄底是 Consolidated 表的行
          </span>
        )}
        <select
          data-testid="batch-filter"
          value={batchFilter}
          onChange={(e) => {
            setBatchFilter(e.target.value)
            setBatchJump(null)
          }}
          className={`rounded-lg border px-2 py-1.5 text-xs ${consBatch !== null ? 'max-w-72 border-amber-300 bg-amber-50' : `${poIndex.byBatch.has(batchFilter) ? 'max-w-72' : 'max-w-48'} border-slate-300 bg-white`}`}
        >
          <option value="">全部批次</option>
          {consBatches.map((b) => (
            <option key={`cons-${b}`} value={consFilterValue(b)}>
              {b}（零件 + 询价）
            </option>
          ))}
          {/* 双击进来的是较早的批次（不在最近 60 个里）时也列出来，下拉才显示得对 */}
          {batchFilter && consBatch === null && !plainBatches.includes(batchFilter) && (
            <option value={batchFilter}>{batchLabel(batchFilter)}</option>
          )}
          {/* 批次后面带这一批已下的 PO 号和供应商（20261111 xxx PO44xxx ZTL；拆分下单的几张都列，各零件的写在批次格里） */}
          {plainBatches.map((b) => (
            <option key={b} value={b}>
              {batchLabel(b)}
            </option>
          ))}
        </select>
        <div
          data-testid="row-order"
          role="group"
          title={
            consView
              ? 'Consolidated 视图按 PO 表的顺序排，不分数量档'
              : '每批里的行怎么排：按零件 = 同一零件的不同数量挨在一起；按数量档 = 先排各零件的第 1 档数量，再第 2 档…（套件里一套用 2 件的零件 20/30 件也和整套 10/15 套归同一档）'
          }
          className={`flex overflow-hidden rounded-lg border border-slate-300 bg-white text-xs ${consView ? 'opacity-50' : ''}`}
        >
          {(
            [
              ['part', '按零件'],
              ['qty', '按数量档'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              data-testid={`row-order-${value}`}
              aria-pressed={rowOrder === value}
              disabled={consView !== null}
              onClick={() => setRowOrder(value)}
              className={`px-2 py-1.5 disabled:cursor-not-allowed ${
                rowOrder === value ? 'bg-slate-700 font-medium text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          data-testid="search-input"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            // 双击批次进来的整批里再搜：照样全表搜，批次筛选回到「全部批次」（Zane 2026-11-30）；
            // 自己在下拉里选的批次不动，搜索只在这一批里
            if (inBatchJump) setBatchFilter('')
            setBatchJump(null)
          }}
          placeholder="搜索 P/N / 描述 / 批次 / 单号…"
          className="w-56 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
        />
        <label className="flex items-center gap-1.5 text-xs text-slate-600">
          <input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />
          显示空行
        </label>
        <span className="text-xs text-slate-400">显示 {visible.length} 行</span>
      </div>
      <MasterTable
        rows={visible}
        hasMaster={master !== null}
        readOnly={readOnly}
        hiddenCols={hiddenCols}
        selected={selected}
        selectedCols={selCols}
        ranges={selRanges}
        onToggleRow={toggleRow}
        onRowDrag={rowDrag}
        onToggleCol={toggleCol}
        onColDrag={colDrag}
        onRangeDrag={rangeDrag}
        onClearSelection={clearSelection}
        onOpenBatch={openBatch}
        marked={marks}
        scrollTo={scrollTo}
        poTags={poTagByRow}
      />
      <div className="text-[11px] text-slate-400">
        {readOnly ? (
          <>
            最新批次显示在最上（导出仍按原顺序）· 「按数量档」= 每批里各零件的同一档数量排在一起 · 双击批次显示整批 · 批次后面绿色的「PO44xxx ZTL」= 这个零件已下给供应商的 PO（近一个月 zill@ 发出的单）· 批次下拉里的 Consolidated = PO 表里的零件和它们各批的询价 ·
            格子里的字可拖选、双击选中后 Ctrl+C 复制，拖出格子是选多格 · A 列选行、表头选列（都可拖选多个；再拖一段、再框一块都是接着加选）→ Ctrl+C 复制 ·
            选行后可「导出所选」单独导出这几行 · Esc 取消全部选中 ·
            供应商列绿色 = 本行最低价 · 选行后 Ctrl+B 进入 NEGO 比价 · 新报价会自动出现在表里
          </>
        ) : (
          <>
            最新批次显示在最上（导出仍按原顺序）· 「按数量档」= 每批里各零件的同一档数量排在一起 · 双击批次显示整批 · 批次后面绿色的「PO44xxx ZTL」= 这个零件已下给供应商的 PO（近一个月 zill@ 发出的单）· 批次下拉里的 Consolidated = PO 表里的零件和它们各批的询价 · 单击格子编辑（Enter 保存 / Esc 取消）·
            格子里的字可拖选后 Ctrl+C 复制，拖出格子是选多格 ·
            A 列选行、表头选列（都可拖选多个；再拖一段、再框一块都是接着加选）→ Ctrl+C 复制 / Delete 清空 / 删除行按钮整行删除 / 导出所选 / Ctrl+Z 撤销 /
            Esc 取消全部选中 ·
            供应商列绿色 = 本行最低价 · 选行后 Ctrl+B 进入 NEGO 比价 · 拖入报价按规则并入，拖入 KK 汇总表整表更新
          </>
        )}
      </div>
      {/* 选区操作条悬浮定位：出现/消失不推移表格（拖选中布局位移会让静止指针误触发 mouseover） */}
      {(selKind || undo) && (
        <div className="fixed bottom-10 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-slate-200 bg-white py-1.5 pr-2 pl-3.5 shadow-xl">
          {selKind && (
            <>
              <span data-testid="selected-count" className="text-xs font-medium text-blue-600">
                {selKind === 'rows'
                  ? `已选 ${selected.size} 行`
                  : selKind === 'cols'
                    ? `已选 ${selCols.size} 列`
                    : selRanges.length === 1
                      ? `已选 ${selRanges[0]!.v2 - selRanges[0]!.v1 + 1}×${selRanges[0]!.c2 - selRanges[0]!.c1 + 1} 格`
                      : `已选 ${selRanges.length} 块格区`}
              </span>
              <button
                type="button"
                data-testid="copy-selection-btn"
                onClick={() => void copySelection()}
                title="复制所选为表格（Ctrl+C），可直接粘贴进 Excel"
                className="rounded-full border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                复制
              </button>
              {!readOnly && (
                <button
                  type="button"
                  data-testid="clear-cells-btn"
                  onClick={clearSelectionCells}
                  title="清空所选内容（Delete）；A 列序号保留"
                  className="rounded-full border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                >
                  清空内容
                </button>
              )}
              {selKind === 'rows' && (
                <button
                  type="button"
                  data-testid="export-selected-btn"
                  disabled={exporting}
                  onClick={exportSelectedRows}
                  title="只把选中的这几行导出成 Excel，列和样式同「导出汇总表」"
                  className="rounded-full border border-green-300 bg-white px-2.5 py-1 text-xs text-green-700 hover:bg-green-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {exporting ? '导出中…' : '导出所选'}
                </button>
              )}
              {selKind === 'rows' && !readOnly && (
                <button
                  type="button"
                  data-testid="delete-rows-btn"
                  onClick={deleteSelectedRows}
                  title="整行删除（A 列序号自动重排；Ctrl+Z 可撤销）"
                  className="rounded-full border border-red-200 bg-white px-2.5 py-1 text-xs text-red-600 hover:bg-red-50"
                >
                  删除行
                </button>
              )}
              <button
                type="button"
                data-testid="clear-selection-btn"
                onClick={clearSelection}
                title="取消选择（Esc）"
                className="rounded-full px-1.5 py-1 text-xs text-slate-400 hover:bg-slate-100"
              >
                ✕
              </button>
            </>
          )}
          {undo && (
            <button
              type="button"
              data-testid="undo-btn"
              onClick={undoMasterEdit}
              title={`撤销：${undo.label}`}
              className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs text-amber-700 hover:bg-amber-100"
            >
              撤销 Ctrl+Z
            </button>
          )}
        </div>
      )}
    </div>
  )
}
