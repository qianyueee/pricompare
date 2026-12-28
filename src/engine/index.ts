export * from './types'
export * from './util'
export { readWorkbook, sheetGrid, MAX_SCAN_ROWS, MAX_SCAN_COLS, type ParsedWorkbook } from './workbook'
export { normalizeHeader, stripParens, matchField, FIELD_LABELS, ALL_FIELDS, type FieldMatch } from './synonyms'
export { detectHeader, scoreHeaderRow, MIN_AUTO_HEADER_SCORE, type HeaderCandidate } from './headerDetect'
export { autoMap, type AutoMapResult } from './columnMap'
export { rankPriceCandidates, probeDataRows } from './priceColumn'
export { extractRows, type ExtractResult } from './extractRows'
export { parsePrice, detectCurrencyFromText } from './normalize/price'
export { parseLeadTime, formatLeadTime } from './normalize/leadtime'
export { SEED_VENDORS, guessVendor, migrateVendorRegistry, type Vendor, type VendorGuessInput } from './vendor'
export { sheetFingerprint } from './fingerprint'
export { analyzeSheet, pickBestSheet, type AnalyzeOptions } from './analyze'
export { buildCompare } from './compare'
export { buildKkWorkbook, type KkExportOptions, type KkExportOutput } from './export/exportKK'
export { KK_HEADERS, KK_LEGACY_HEADERS, KK_SHEET_NAME, KK_COL, KK_VENDOR_COLS, isKkVendorCol } from './export/kkLayout'
export {
  KK_COL_COUNT,
  MASTER_MAX_ROWS,
  parseMasterWorkbook,
  parseMasterWorkbookDetailed,
  migrateMasterLayout,
  kkColumnMap,
  findMasterSheet,
  isMasterWorkbook,
  isPlaceholderRow,
  isDataRow,
  kkHeaderMatchCount,
  withCells,
  type MasterCell,
  type MasterRow,
  type MasterRowOrigin,
  type MasterData,
  type PassthroughSheet,
  type ParsedMaster,
} from './master/model'
export {
  planMerge,
  applyMerge,
  guessBatchLabel,
  type MergeOptions,
  type MergeAction,
  type MergeChange,
  type MergePlan,
} from './master/merge'
export {
  planAddRows,
  applyAddRows,
  type AddRowInput,
  type AddRowsPlan,
  type AddRowsPlanItem,
} from './master/addRows'
export { KZ_PREFIX, kzQuoteNo, normalizeReceivedDate, seqIndex, seqLetters, todayYmd } from './master/quoteNo'
export {
  KIT_DESCRIPTION,
  KIT_EXCLUDE_TAGS,
  KIT_MARK,
  KIT_REASON_LABELS,
  formatKitSpec,
  isKitReasonLabel,
  isKitSpecText,
  isKitTotalCells,
  isKitTotalRow,
  parseKitSpec,
  type KitMember,
} from './master/kitSpec'
export {
  batchFamily,
  classifyNote,
  fmtMoney,
  kitBreakdown,
  kitCellTip,
  kitMissingText,
  missingText,
  refreshKitTotals,
  vendorNote,
  type KitColumnInfo,
  type KitMissing,
  type KitOwnRowPrice,
  type KitRowInfo,
} from './master/kitTotal'
export {
  suggestBatchFromMaster,
  partSetOverlap,
  resolveBatchSuggestion,
  type BatchSuggestion,
  type BatchSibling,
} from './master/batchMatch'
export {
  buildMasterWorkbook,
  buildMasterSubsetWorkbook,
  type MasterExportOutput,
  type MasterSubsetExportOutput,
} from './master/exportMaster'
export { type SubsetExportOptions } from './master/subsetExport'
export {
  QUOTE_EA_RATE,
  QUOTE_EA_MULTIPLIERS,
  QUOTE_EA_DEFAULT_MULTIPLIER,
  parseCleaningGrade,
  roundQuoteEa,
  quoteEaFor,
  quoteEaFormula,
  type CleaningGrade,
} from './master/quoteEa'
export { buildNegoWorkbook } from './export/exportNego'
export { cleanMasterAmounts, cleanAmountString, AMOUNT_COLS, type CleanResult } from './master/clean'
export { deleteMasterRows, clearMasterCells } from './master/edit'
export {
  pnTiers,
  isPricedTier,
  buildNegoLine,
  negoPriceRows,
  negoNotes,
  optimalSumOf,
  buildNegoSummary,
  negoToTsv,
  resolveNegoInput,
  negoTierLines,
  dedupeNegoLinesByPn,
  carryQtyFor,
  tierQtys,
  minQtyFor,
  stepQtyTier,
  type PnTier,
  type PnResolution,
  type NegoLine,
  type NegoVendor,
  type NegoSummary,
  type NegoSummaryLine,
} from './master/nego'
export { negoMergeText, pasteNegoGrid, type NegoInputLine, type NegoPasteMerge } from './master/negoPaste'
export { parsePastedGrid } from './master/paste'
export { pnKey } from './master/pnKey'
export { KK_VENDOR_SLOT_HEADERS } from './export/kkLayout'
export { patchMasterWorkbook, isMacroEnabledWorkbook, type PatchResult } from './master/patchExport'
export {
  applyMasterOp,
  opShiftsRows,
  describeMasterOp,
  type MasterOp,
  type CellChange,
  type OpResult,
  type MergeSummary,
} from './master/ops'
export {
  ALWAYS_HIDDEN_COLS,
  COPY_BAND_FILLS,
  ROW_COPY_FIRST_COL,
  VIEWER_HIDDEN_COLS,
  cellRangesToClipboard,
  cellsToClipboard,
  copyColumns,
  copyRowCells,
  hiddenColsFor,
  masterRowsToClipboard,
  tsvCell,
  toExcelHtml,
  toExcelTsv,
} from './master/copy'
export type { CopyPayload, RangeRow } from './master/copy'
