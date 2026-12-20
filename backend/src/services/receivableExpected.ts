import { loadTargets, type RowTarget } from './payments'
import { paySummary, isSettled, payTolerance } from './paymentMatch'

// What each open receivable should still bring in. The ledger row keeps the full invoice value until it is settled, and
// GRN shortfalls / credit notes sit beside it as separate negative rows — including for invoices long since paid — so
// summing rows is not what clients owe. Here each invoice is worked out the way payments are: accepted value less TDS,
// credit notes and what has been paid. Read-time only; nothing stored changes.

const r2 = (n: number) => Math.round(n * 100) / 100
const CREDIT_KINDS = ['grn_credit', 'credit_note']
const BILL_KINDS = ['challan', 'imported_invoice']

// Still to come on one invoice. A client on the 'invoice' basis (Noice) still pays what its GRN accepted, so a shortfall
// no credit note covers yet comes off too. Paid, or paid with an accepted deduction → nothing more.
export function stillExpected(t: Pick<RowTarget, 'basis' | 'invoiceValue' | 'grnValue' | 'taxRatio' | 'creditNotes' | 'paid'>): number {
  const s = paySummary(t)
  if (isSettled(s.status)) return 0
  const uncredited = t.basis === 'invoice' && t.grnValue != null ? Math.max(0, t.invoiceValue - t.grnValue - t.creditNotes) : 0
  const rest = r2(s.remaining - uncredited)
  return s.paid > 0 && rest <= payTolerance(s.expected) ? 0 : Math.max(0, rest)   // a rounding tail on a paid invoice isn't owed
}

// Pure: sets expectedAmount on open receivables. Rows on the same invoice share one figure, filled in order up to each
// row's amount — so a delivery that is in the ledger twice counts once. Credits → 0 (already inside their invoice's
// figure). A bill B2B Billing doesn't hold is left alone and counts at its ledger amount.
export function applyExpected(entries: any[], targets: RowTarget[]): void {
  const byId = new Map<string, RowTarget>()
  for (const t of targets) for (const id of t.ids) byId.set(id, t)
  const left = new Map<string, number>()
  for (const e of entries) {
    if (e.type !== 'receivable' || e.status !== 'open') continue
    if (CREDIT_KINDS.includes(e.source?.kind)) { e.expectedAmount = 0; continue }
    const t = BILL_KINDS.includes(e.source?.kind) ? byId.get(String(e.source?.id)) : undefined
    if (!t) continue
    const rest = left.get(t.rowId) ?? stillExpected(t)
    e.expectedAmount = r2(Math.min(rest, Math.max(0, Number(e.amount) || 0)))
    left.set(t.rowId, r2(rest - e.expectedAmount))
  }
}

// The Ledger asks for its timeline and its list at the same moment; both share one read of the register.
const inflight = new Map<string, Promise<RowTarget[]>>()
export async function attachExpectedAmounts(orgId: string, entries: any[]): Promise<void> {
  const gstins = [...new Set(entries.filter(e => e.type === 'receivable' && e.status === 'open' && BILL_KINDS.includes(e.source?.kind))
    .map(e => String(e.party?.gstin ?? '')).filter(Boolean))].sort()
  const key = `${orgId}|${gstins.join()}`
  let p = inflight.get(key)
  if (!p) { p = loadTargets(orgId, gstins).finally(() => inflight.delete(key)); inflight.set(key, p) }
  applyExpected(entries, await p)
}
