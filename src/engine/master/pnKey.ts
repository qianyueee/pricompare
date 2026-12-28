import type { MasterCell } from './model'

/**
 * 零件号带的版本后缀：0842828-002_AA、1330723-000 AB、0156127-000_revAA_KT（末尾的 KT 是旧文件名里带的）。
 * 只认「7 位-3 位」的号，_NEW、_PROTO 这种名字不算版本。
 */
const PN_SUFFIX_RE = /^(\d{7}-\d{3})[_\s]+(?:REV\.?\s*)?([A-Z]{1,2})(?:[_\s]*KT)?$/

const upper = (v: MasterCell | undefined): string => String(v ?? '').trim().toUpperCase()

/** 比价页认零件号用：不分大小写、去首尾空白、去掉版本后缀（0842828-002_AA 和 0842828-002 是同一个零件） */
export function pnKey(v: MasterCell | undefined): string {
  return upper(v).replace(PN_SUFFIX_RE, '$1')
}

/** 零件号后缀里的版本（0842828-002_AA → AA）；没有为 '' */
export function pnSuffixRev(v: MasterCell | undefined): string {
  return upper(v).match(PN_SUFFIX_RE)?.[2] ?? ''
}

/** 比版本用：大写、去掉括号里的说明（「AB（AA）」→ AB）；没写或写「/」为 '' */
export function revKey(v: MasterCell | undefined): string {
  const s = upper(v)
    .replace(/[（(].*$/, '')
    .trim()
  return s === '/' ? '' : s
}
