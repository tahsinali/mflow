// Batch-code generation. Codes are SUGGESTED (auto) but always EDITABLE by the packer — the packer
// sets a PACKING DATE (blank by default, may be future-dated) and the code composes from it.
//
// Formats are per-client/brand:
//  - NOICE / Rainier Foods:  RF + B + DD + ML + YY + SKU   (e.g. 27 Jun 2026, SKU 01 -> RFB27F2601)
//  - Mill Story (own brand): ⚠️ NOT YET IMPLEMENTED — the format PDF could not be read (permission
//    denied). Do NOT invent it. Until the real spec is provided, suggestBatchCode returns null for
//    Mill Story so the UI keeps manual entry.
//
// Month letter table (shared): Jan A, Feb B, Mar C, Apr D, May E, Jun F, Jul G, Aug H, Sep I, Oct J,
// Nov K, Dec L.

const MONTH_LETTERS = 'ABCDEFGHIJKL'
const pad2 = (n: number) => String(n).padStart(2, '0')

export interface BatchDate { year: number; month: number; day: number } // month 1-12, day 1-31

// Month (1-12) -> letter. Returns '' for out-of-range.
export function monthLetter(month1to12: number): string {
  return month1to12 >= 1 && month1to12 <= 12 ? MONTH_LETTERS[month1to12 - 1] : ''
}

// Parse a calendar date from an ISO 'YYYY-MM-DD' (or fuller ISO) string, as a plain date (no timezone
// math — the packing date is a calendar day the packer picked, not an instant).
export function parseBatchDate(iso?: string | null): BatchDate | null {
  if (!iso) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso))
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

// NOICE / Rainier Foods: RF + B + DD + ML + YY + SKU
export function noiceBatchCode(d: BatchDate, skuCode: string): string {
  return `RFB${pad2(d.day)}${monthLetter(d.month)}${pad2(d.year % 100)}${skuCode}`
}

// Which client format to use + the per-client code (NOICE 2-digit SKU code / Mill Story product code).
export type BatchFormat =
  | { kind: 'noice'; skuCode: string }
  | { kind: 'millstory'; productCode: string }  // format PDF unread — not yet buildable

// Suggest a batch code for the given (format, packing date). Returns null when the format isn't
// implemented (Mill Story) or the date is missing — the caller then keeps the code manually editable
// and, per W4g, shows "Select packing date to complete the batch code".
export function suggestBatchCode(fmt: BatchFormat, date: BatchDate | null): string | null {
  if (!date) return null
  if (fmt.kind === 'noice') return noiceBatchCode(date, fmt.skuCode)
  return null // millstory: real format pending — never invent it
}
