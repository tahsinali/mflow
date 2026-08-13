// Commit-time helpers for splitting one uploaded file's lines across the month(s) their own
// transaction dates actually fall in — a file can carry stray rows outside its nominal period (a
// misfiled month, a bank export quirk) and each row must land under its real month, not whatever
// month the operator happened to type at upload. Both functions are pure/DB-free so they're unit
// testable without a parse cache or Mongo fixture.

// Identity for "is this the same transaction I saw on a previous upload" — a Chq/Ref No or UTR is a
// far more reliable match than position or counterparty text (which can be transcribed slightly
// differently across separate AI parses of the same underlying data). Falls back to a content key
// (date + direction + amount + counterparty/description) when the source has no reference number.
export function transactionKey(l: {
  date: string | null; direction: string; amount: number
  counterparty?: string | null; description?: string | null; referenceNo?: string | null
}): string {
  if (l.referenceNo && l.referenceNo.trim()) return `ref:${l.referenceNo.trim().toLowerCase()}`
  const datePart = l.date ? new Date(l.date).toISOString().slice(0, 10) : ''
  const who = (l.counterparty || l.description || '').toLowerCase().trim()
  return `ck:${datePart}|${l.direction}|${l.amount}|${who}`
}

export interface BalanceLine { date: string | null; direction: 'in' | 'out'; amount: number; balanceAfter: number | null }
export interface MonthlyBalance { opening: number | null; closing: number | null }

const r2 = (n: number) => Math.round(n * 100) / 100

// Sort by full date+time (falls back to the source's own row order for ties — Array.sort is stable).
// A busy statement can list a dozen+ transactions on one day; without the time component every
// same-day row is a tie, and since most bank exports list rows newest-first, a naive date-only sort
// (or worse, no sort at all) picks the WRONG row as "the day's first/last transaction" for balance
// derivation. Shared here so every balance-derivation path (file-level and per-month) agrees.
export function sortChronologically<T extends { date: string | null }>(lines: T[]): T[] {
  return lines.slice().sort((a, b) => {
    const ta = a.date ? new Date(a.date).getTime() : 0
    const tb = b.date ? new Date(b.date).getTime() : 0
    return ta - tb
  })
}

// For each calendar month a dated line falls in, work out that month's opening/closing balance from
// the per-row running balance (`balanceAfter`) rather than assuming the whole file's parsed opening/
// closing belongs to one arbitrary month. A month's opening = the running balance right after the
// immediately preceding row (chronologically, across the whole file, regardless of which month THAT
// row is in); its closing = the running balance after its own last row. The file-level opening/
// closing (as parsed/derived for the whole statement) is only used to seed the very first row (when
// there's no preceding row to inherit from) and to backstop the very last row's closing when even its
// own balanceAfter is missing. Undated lines aren't placed here — the caller decides their fallback
// month (typically the file's overall detected month).
export function deriveMonthlyBalances(
  lines: BalanceLine[], fileOpening: number | null, fileClosing: number | null,
): Map<string, MonthlyBalance> {
  const dated = sortChronologically(lines.filter((l): l is BalanceLine & { date: string } => !!l.date))
  const result = new Map<string, MonthlyBalance>()
  for (let i = 0; i < dated.length; i++) {
    const l = dated[i]
    const month = l.date.slice(0, 7)
    if (!result.has(month)) {
      let opening: number | null = null
      if (i > 0 && dated[i - 1].balanceAfter !== null) opening = dated[i - 1].balanceAfter
      else if (l.balanceAfter !== null) opening = r2(l.balanceAfter! - (l.direction === 'in' ? l.amount : -l.amount))
      else if (i === 0) opening = fileOpening
      result.set(month, { opening, closing: null })
    }
    if (l.balanceAfter !== null) result.get(month)!.closing = l.balanceAfter
  }
  if (dated.length) {
    const lastMonth = dated[dated.length - 1].date.slice(0, 7)
    const lastBucket = result.get(lastMonth)!
    if (lastBucket.closing === null && fileClosing !== null) lastBucket.closing = fileClosing
  }
  return result
}
