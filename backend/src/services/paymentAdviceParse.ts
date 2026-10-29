import Anthropic from '@anthropic-ai/sdk'
import { parseDdMmYyyy } from './channelSalesParse'

// Read a client's payment advice (B2B payments spec §2): Noice/Moksh's Zoho "Payments Made" and Eternal's "Payment
// advice from Eternal" (Hyperpure, Blinkit). Claude reads the PDF; everything after the network call is pure and
// unit-tested — the normaliser, the arithmetic check and the trust decision (D19).

export type AdviceTemplate = 'zoho' | 'eternal'
export interface ParsedAdviceLine {
  invoiceRef: string
  invoiceDate: string | null       // as printed — their booking date, never used to match
  billAmount: number | null        // Zoho "Bill Amount" (our invoice − TDS) · Eternal "Total Amount" (their GRN value)
  base: number | null              // Eternal only
  gst: number | null               // Eternal only
  tds: number | null               // Eternal only — Zoho never prints TDS
  paid: number                     // Zoho "Payment Amount" · Eternal "Net Payable"
}
export interface ParsedAdvice {
  documentKind: 'payment_advice' | 'other'
  template: AdviceTemplate | null
  payerName: string | null
  payerGstin: string | null
  payeeName: string | null
  payeeGstin: string | null
  paymentNo: string | null
  paidOn: string | null            // YYYY-MM-DD
  utrs: { utr: string; amount: number | null }[]
  amount: number | null            // the money that moved: Zoho "Amount Paid" · Eternal "Final Amount"
  lines: ParsedAdviceLine[]
  // Notes the client set off against this payment (Eternal "Credit Note/Debit Note Adjusted": their debit note for a
  // shortfall/rejection) — the lines are paid in full and these come off the total. Amounts are positive.
  deductions: AdviceDeduction[]
  deductionTotal: number | null    // the section's printed Total (rounded to the rupee; the rows may not be)
}
export interface AdviceDeduction { ref: string | null; invoiceRef: string | null; date: string | null; description: string | null; amount: number }
// What came off the lines: the printed total when there is one — that is what the final amount was computed from.
export const deductedOf = (p: Pick<ParsedAdvice, 'deductions' | 'deductionTotal'>): number =>
  p.deductionTotal ?? r2(p.deductions.reduce((s, d) => s + d.amount, 0))

const str = (v: any): string | null => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : null
const num = (v: any): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const n = Number(v.replace(/[₹,\s]/g, ''))
  return v.trim() && Number.isFinite(n) ? n : null
}
const r2 = (n: number) => Math.round(n * 100) / 100
export const normUtr = (s: string | null | undefined): string | null => {
  const u = String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return u.length >= 8 ? u : null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
// "20-10-2026" (Zoho) or "Oct 15, 2026" (Eternal) → YYYY-MM-DD. Anything else → null.
export function adviceDay(v: any): string | null {
  const s = str(v)
  if (!s) return null
  const m = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s)
  if (m) {
    const mo = MONTHS.indexOf(m[1].toLowerCase())
    return mo < 0 ? null : `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`
  }
  const d = parseDdMmYyyy(s)   // midnight UTC of that calendar day
  return d ? d.toISOString().slice(0, 10) : null
}

// Pure: shape + clean whatever Claude returned.
export function normalizeParsedAdvice(raw: any): ParsedAdvice {
  const t = String(raw?.template ?? '').toLowerCase()
  const template: AdviceTemplate | null = t === 'zoho' || t === 'eternal' ? t : null
  const lines: ParsedAdviceLine[] = (Array.isArray(raw?.lines) ? raw.lines : [])
    .map((l: any) => ({
      invoiceRef: str(l?.invoiceRef) ?? '', invoiceDate: str(l?.invoiceDate),
      billAmount: num(l?.billAmount), base: num(l?.baseValue), gst: num(l?.gst), tds: num(l?.tds), paid: num(l?.paid),
    }))
    // The totals row ("Total 4,721.800 …") is not an invoice.
    .filter((l: any) => l.invoiceRef && !/^total$/i.test(l.invoiceRef) && l.paid != null)
  const utrs = (Array.isArray(raw?.utrs) ? raw.utrs : [])
    .map((u: any) => ({ utr: normUtr(u?.utr), amount: num(u?.amount) }))
    .filter((u: any): u is { utr: string; amount: number | null } => !!u.utr)
  const deductions: AdviceDeduction[] = (Array.isArray(raw?.deductions) ? raw.deductions : [])
    .map((d: any) => ({ ref: str(d?.ref), invoiceRef: str(d?.invoiceRef), date: adviceDay(d?.date) ?? str(d?.date), description: str(d?.description), amount: num(d?.amount) }))
    .filter((d: any) => d.amount != null && d.amount !== 0 && !/^total$/i.test(d.ref ?? ''))
    .map((d: any) => ({ ...d, amount: Math.abs(d.amount) }))
  const dt = num(raw?.deductionTotal)
  return {
    documentKind: String(raw?.documentKind ?? '').toLowerCase() === 'payment_advice' ? 'payment_advice' : 'other',
    template,
    payerName: str(raw?.payer?.name), payerGstin: str(raw?.payer?.gstin)?.toUpperCase() ?? null,
    payeeName: str(raw?.payee?.name), payeeGstin: str(raw?.payee?.gstin)?.toUpperCase() ?? null,
    paymentNo: str(raw?.paymentNo),
    paidOn: adviceDay(raw?.paymentDate),
    utrs,
    amount: num(raw?.amount),
    lines,
    deductions,
    deductionTotal: dt == null || dt === 0 ? null : Math.abs(dt),
  }
}

// Pure: do the figures add up? The lines, less any notes set off against them, must sum to the money that moved (±₹1) — otherwise a misread digit would
// settle the wrong amount on some invoice. Eternal's columns are also checked across (base + GST = total, total −
// TDS = net) to a few paise, since it prints three decimals and rounds per column.
export function adviceArithmeticErrors(p: ParsedAdvice): string[] {
  const errs: string[] = []
  if (!p.lines.length) errs.push('no_lines')
  if (p.amount == null) errs.push('no_amount')
  else if (Math.abs(r2(p.lines.reduce((s, l) => s + l.paid, 0) - deductedOf(p)) - p.amount) > 1) errs.push('lines_vs_amount')
  if (p.deductionTotal != null && p.deductions.length && Math.abs(r2(p.deductions.reduce((s, d) => s + d.amount, 0)) - p.deductionTotal) > 1) errs.push('deductions_vs_total')
  if (p.utrs.length && p.utrs.every(u => u.amount != null) && p.amount != null
    && Math.abs(r2(p.utrs.reduce((s, u) => s + (u.amount ?? 0), 0)) - p.amount) > 1) errs.push('utrs_vs_amount')
  for (const l of p.lines) {
    if (l.paid < 0) errs.push(`negative:${l.invoiceRef}`)
    if (p.template === 'eternal') {
      if (l.base != null && l.gst != null && l.billAmount != null && Math.abs(l.base + l.gst - l.billAmount) > 0.05) errs.push(`base_gst_vs_total:${l.invoiceRef}`)
      if (l.billAmount != null && l.tds != null && Math.abs(l.billAmount - l.tds - l.paid) > 0.05) errs.push(`total_tds_vs_net:${l.invoiceRef}`)
    }
    if (p.template === 'zoho' && l.billAmount != null && l.paid > l.billAmount + 0.01) errs.push(`paid_over_bill:${l.invoiceRef}`)
  }
  return errs
}

// Company-name key, same rule as the debit-note intake: "Rainier Foods & Health Pvt. Ltd" ≡ "RAINIER FOODS AND HEALTH
// PRIVATE LIMITED". Eternal truncates our name ("RAINIER FOODS AND HEALTH PRIVATE LI"), so a prefix of ours counts.
const nameKey = (n: string | null | undefined) => String(n ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ')
  .split(/\s+/).filter(Boolean).map(w => w === 'pvt' ? 'private' : w === 'ltd' ? 'limited' : w).join(' ')

// Pure: why this advice can't go to the confirm queue as read, or null. It must describe itself as a payment advice,
// be addressed to US, carry a UTR, a date and lines that add up.
export function adviceParkReason(p: ParsedAdvice, ours: { legalName: string | null; gstin: string | null }): string | null {
  if (p.documentKind !== 'payment_advice' || !p.template) return 'not_a_payment_advice'
  if (!ours.legalName && !ours.gstin) return 'company_identity_unset'
  if (p.payeeGstin && ours.gstin && p.payeeGstin !== ours.gstin.toUpperCase()) return 'payee_not_us'
  if (!p.payeeGstin && p.payeeName && ours.legalName) {
    const a = nameKey(p.payeeName), b = nameKey(ours.legalName)
    if (!(b.startsWith(a) || a.startsWith(b))) return 'payee_not_us'
  }
  if (!p.utrs.length) return 'no_utr'
  if (!p.paidOn) return 'no_date'
  const errs = adviceArithmeticErrors(p)
  return errs.length ? `arithmetic:${errs.join(',')}` : null
}

// Parse a payment-advice PDF with Claude. Same model + settings as the debit-note and GRN reads (a money-critical
// tabular read; thinking off so it can't eat the JSON budget).
export async function parsePaymentAdvicePdf(base64Pdf: string): Promise<ParsedAdvice> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const instruction = `This should be a PAYMENT ADVICE: a customer telling its supplier which invoices a bank payment settles. Two known layouts:
- "zoho": a Zoho Books "PAYMENTS MADE" page (Payment#, Payment Date, UTR Number, Amount Paid) with a "Payment for" table: Bill Number | Bill Date | Bill Amount | Payment Amount.
- "eternal": "Payment advice from Eternal" with a UTR table and an "Invoice Break-up" table: Invoice Reference | Invoice Date | Base Value | GST | Total Amount | TDS Deducted | Net Payable; sometimes followed by a "Credit Note/Debit Note Adjusted" table: CN/DN Reference | Invoice Reference | CN/DN Date | CN/DN Description | CN/DN Amount, with its own Total, then "Final Amount".
Return ONLY a JSON object, no prose:
{"documentKind": "payment_advice"|"other",
 "template": "zoho"|"eternal"|"other",
 "payer": {"name": string|null, "gstin": string|null},      // the company that PAID (Zoho: the letterhead; Eternal: "Eternal")
 "payee": {"name": string|null, "gstin": string|null},      // the company PAID TO (Zoho "Paid To"; Eternal "Vendor Name")
 "paymentNo": string|null,                                  // Zoho "Payment#"; null for Eternal
 "paymentDate": string|null,                                // exactly as printed, e.g. "20-10-2026" or "Oct 15, 2026"
 "utrs": [{"utr": string, "amount": number|null}],          // every UTR printed, with its amount if printed
 "amount": number|null,                                     // Zoho "Amount Paid"; Eternal "Final Amount"
 "lines": [{"invoiceRef": string, "invoiceDate": string|null, "billAmount": number|null, "baseValue": number|null, "gst": number|null, "tds": number|null, "paid": number}],
 "deductions": [{"ref": string|null, "invoiceRef": string|null, "date": string|null, "description": string|null, "amount": number}],   // credit/debit notes adjusted against this payment; [] if none
 "deductionTotal": number|null}                             // that table's printed "Total"; null if no such table
For zoho lines: invoiceRef = Bill Number, billAmount = Bill Amount, paid = Payment Amount, baseValue/gst/tds = null.
For eternal lines: invoiceRef = Invoice Reference, billAmount = Total Amount, baseValue = Base Value, gst = GST, tds = TDS Deducted, paid = Net Payable.
For deductions: one entry per row of the "Credit Note/Debit Note Adjusted" table (ref = CN/DN Reference, date as printed, amount as printed); never its "Total" row, which goes in deductionTotal.
List EVERY invoice row, in order, and never the "Total" row. Copy invoice references EXACTLY as printed, typos included. Numbers are plain numbers without currency symbols or thousands separators.`
  const resp = await client.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 8192,
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
      { type: 'text', text: instruction },
    ] }],
  })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  return normalizeParsedAdvice(JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)))
}
