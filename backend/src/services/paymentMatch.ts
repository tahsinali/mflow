import { looseInvoiceKey } from './grnParse'

// The arithmetic of the B2B payments spec (docs/superpowers/specs/2026-10-25-b2b-payments-design.md) — all pure:
// what an invoice should be paid (D4–D6), which invoice an advice line or bank credit is for (D8, D11), and what an
// invoice's payment status is (D7). The DB layer (services/payments.ts) feeds it and stores the answers.

export type PaymentBasis = 'invoice' | 'grn'

// One invoice a payment can land on, as B2B Billing sees it.
export interface PayTarget {
  kind: 'challan' | 'imported'
  id: string
  invoiceNo: string | null
  clientGstin: string
  date: string | null              // YYYY-MM-DD invoice date — "oldest first" on a tie
  invoiceValue: number             // GST-inclusive
  grnValue: number | null          // GST-inclusive; null = no GRN yet
  taxRatio: number                 // taxable ÷ GST-inclusive (1/1.05 for 5%)
  basis: PaymentBasis
  creditNotes: number              // credit notes whose deduction landed on this invoice (positive ₹)
  paid: number                     // confirmed payments already on it
}

const r2 = (n: number) => Math.round(n * 100) / 100
export const TDS_RATE = 0.001     // 0.1% of taxable (TDS u/s 194Q) — Shobhit, 2026-10-25

// What the client pays on: Noice on our invoice, the rest on what their GRN accepted. A GRN-basis invoice with no GRN
// yet is expected on the invoice value (nothing better is known).
export const basisValue = (t: Pick<PayTarget, 'basis' | 'invoiceValue' | 'grnValue'>) =>
  t.basis === 'grn' && t.grnValue != null ? t.grnValue : t.invoiceValue
export const tdsOn = (valueInclGst: number, taxRatio: number) => r2(valueInclGst * taxRatio * TDS_RATE)

export interface Expected { basisValue: number; tds: number; creditNotes: number; grnShort: number; expected: number }
// D6: expected payment = basis − TDS − credit notes landed on this bill.
export function expectedOf(t: Pick<PayTarget, 'basis' | 'invoiceValue' | 'grnValue' | 'taxRatio' | 'creditNotes'>): Expected {
  const b = basisValue(t)
  const tds = tdsOn(b, t.taxRatio)
  const grnShort = t.basis === 'grn' && t.grnValue != null ? r2(Math.max(0, t.invoiceValue - t.grnValue)) : 0
  return { basisValue: b, tds, creditNotes: r2(t.creditNotes), grnShort, expected: r2(b - tds - t.creditNotes) }
}

// "Fully explained" slack: rounding between their print and our arithmetic (D6).
export const payTolerance = (amount: number) => Math.max(2, Math.abs(amount) * 0.0002)

// ---- status (D7) ---------------------------------------------------------------------------------------

export type PayStatus = 'unpaid' | 'overdue' | 'part_paid' | 'short' | 'paid'
export interface PaySummary extends Expected {
  paid: number
  remaining: number                // expected − paid; > 0 still owed / unexplained, < 0 overpaid
  status: PayStatus
  paidOnGrn: boolean               // paid as the GRN minus TDS while the invoice was higher: fair, a debit note squares it
}
// Unpaid / overdue until money arrives. Paid when what came in is within tolerance of what was expected. Below that,
// "short" when the payment is clearly meant to be the whole of it (≥ 90% of expected) and the rest is a deduction
// nobody explained (MS1227's ₹445.89), else "part-paid" — more money is still coming (MS001248: ₹9,064 of ₹89,645).
export function paySummary(t: Pick<PayTarget, 'basis' | 'invoiceValue' | 'grnValue' | 'taxRatio' | 'creditNotes' | 'paid'>, overdue = false): PaySummary {
  const e = expectedOf(t)
  const paid = r2(t.paid)
  const remaining = r2(e.expected - paid)
  // A bill its credit notes cover whole has nothing left to pay (DN-03366 took all of MS001673 and MS001701).
  const covered = t.creditNotes > 0 && remaining <= payTolerance(e.basisValue)
  const status: PayStatus = paid <= 0 && !covered ? (overdue ? 'overdue' : 'unpaid')
    : remaining <= payTolerance(e.expected) ? 'paid'
    : paid >= e.expected * 0.9 ? 'short'
    : 'part_paid'
  // A client paying what its GRN accepted, less TDS, has paid in full even when our invoice was higher (Shobhit
  // 2026-11-24: Noice pays exactly GRN − TDS). The gap is a GRN shortfall a debit note answers, not a short payment.
  // Noice sometimes takes the TDS on our invoice value while paying the GRN value (MS001661: ₹10,600.90 − ₹13.19), so
  // either TDS counts.
  const onGrn = t.grnValue != null && t.grnValue < t.invoiceValue - 1
    ? [tdsOn(t.grnValue, t.taxRatio), tdsOn(t.invoiceValue, t.taxRatio)].map(tds => r2(t.grnValue! - tds)) : null
  if (status !== 'paid' && paid > 0 && onGrn?.some(v => Math.abs(v - paid) <= payTolerance(v)))
    return { ...e, paid, remaining, status: 'paid', paidOnGrn: true }
  return { ...e, paid, remaining, status, paidOnGrn: false }
}
export const isSettled = (s: PayStatus) => s === 'paid' || s === 'short'

// ---- matching an advice line (D8) ----------------------------------------------------------------------

export interface AdviceLineLite { invoiceRef: string; billAmount: number | null; paid: number }
export type SuggestedBy = 'number+amount' | 'number' | 'amount' | null
export interface LineMatch { target: PayTarget | null; suggestedBy: SuggestedBy; candidates: PayTarget[] }

// Does what the advice prints for this line agree with this invoice? Noice prints "Bill Amount" = our invoice − TDS;
// Eternal prints "Total Amount" = its GRN value (our invoice when it took everything). A line with no bill amount
// (never seen) can only be checked by what it paid.
export function amountFits(line: AdviceLineLite, t: PayTarget, template: 'zoho' | 'eternal'): boolean {
  if (line.billAmount == null) return line.paid <= t.invoiceValue + 1
  if (template === 'zoho') {
    const net = r2(t.invoiceValue - tdsOn(t.invoiceValue, t.taxRatio))
    return Math.abs(line.billAmount - net) <= Math.max(1, net * 0.0005)
  }
  const near = (v: number) => Math.abs(line.billAmount! - v) <= Math.max(2, v * 0.002)
  return (t.grnValue != null && near(t.grnValue)) || near(t.invoiceValue)
}

// Digits-only edit distance ≤ 1: "MS1281" for MS1218 is a transposition, "MS12l8" an OCR slip — a typo the amount can
// confirm, never a different invoice on its own.
function nearNumber(a: string, b: string): boolean {
  const x = a.replace(/\D/g, '').replace(/^0+/, ''), y = b.replace(/\D/g, '').replace(/^0+/, '')
  if (!x || !y || Math.abs(x.length - y.length) > 1) return false
  if (x === y) return true
  if (x.length === y.length) {
    const diff = [...x].map((c, i) => c !== y[i] ? i : -1).filter(i => i >= 0)
    return diff.length === 1 || (diff.length === 2 && diff[1] === diff[0] + 1 && x[diff[0]] === y[diff[1]] && x[diff[1]] === y[diff[0]])
  }
  const [s, l] = x.length < y.length ? [x, y] : [y, x]
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true
  return false
}

const byDate = (a: PayTarget, b: PayTarget) => (a.date ?? '').localeCompare(b.date ?? '')

// Which invoice an advice line pays. The number first (loosely: MS001236 ≡ MS1236 ≡ MS1236_F), the amount to break a
// tie — the old sheet's MS1236 and MFlow's MS001236 are different invoices with different totals. No number hit: a
// near-miss number whose amount agrees (a typo), else an amount that only one open invoice fits. The advice's date is
// ignored (spec §2: it is their booking date).
export function matchAdviceLine(line: AdviceLineLite, targets: PayTarget[], template: 'zoho' | 'eternal'): LineMatch {
  const key = looseInvoiceKey(line.invoiceRef)
  const byNo = key ? targets.filter(t => t.invoiceNo && looseInvoiceKey(t.invoiceNo) === key) : []
  if (byNo.length) {
    const fit = byNo.filter(t => amountFits(line, t, template))
    if (fit.length === 1) return { target: fit[0], suggestedBy: 'number+amount', candidates: byNo }
    if (byNo.length === 1) return { target: byNo[0], suggestedBy: 'number', candidates: byNo }
    return { target: null, suggestedBy: null, candidates: [...byNo].sort(byDate) }
  }
  const open = targets.filter(t => amountFits(line, t, template))
  const typo = open.filter(t => t.invoiceNo && nearNumber(t.invoiceNo, line.invoiceRef))
  if (typo.length === 1) return { target: typo[0], suggestedBy: 'amount', candidates: open }
  if (open.length === 1) return { target: open[0], suggestedBy: 'amount', candidates: open }
  return { target: null, suggestedBy: null, candidates: [...open].sort(byDate) }
}

// ---- matching a bank credit (D11) ----------------------------------------------------------------------

// A Firstclub credit is one invoice's expected payment (GRN − TDS). Among the open invoices it fits, the oldest — the
// ₹7,476 repeat order has dozens of identical invoices and the sheet shows they are paid in order. Amount is evidence,
// not proof (one credit fit the wrong invoices outright), so it is only ever a suggestion.
export function matchBankCredit(amount: number, targets: PayTarget[]): { target: PayTarget | null; candidates: PayTarget[] } {
  const fits = targets
    .filter(t => { const s = paySummary(t); return s.status !== 'paid' && Math.abs(s.remaining - amount) <= payTolerance(amount) })
    .sort(byDate)
  return { target: fits[0] ?? null, candidates: fits }
}

// "NEFT IN42629450184155 FIRSTCLUB TECHNOLOGY PRIVAT" / "HDFCH01334124784" / "HSBCN52026101697656012" → the UTR token.
export function utrFromText(s: string | null | undefined): string | null {
  const toks = String(s ?? '').toUpperCase().split(/[\s/|:,-]+/).filter(Boolean)
  const hit = toks.find(t => /^[A-Z]{2,6}\d[A-Z0-9]{7,}$/.test(t) && (t.match(/\d/g) ?? []).length >= 8)
    ?? toks.find(t => /^\d{10,22}$/.test(t))
  return hit ?? null
}
