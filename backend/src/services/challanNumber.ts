import Counter from '../models/Counter'

// Indian financial year (Apr–Mar), in IST, formatted "YYYY-YY".
export function financialYear(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  const y = ist.getUTCFullYear()
  const m = ist.getUTCMonth() // 0=Jan
  const startYear = m >= 3 ? y : y - 1 // Apr (3) starts the FY
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`
}

// Atomic per (org, FY, series) sequence. Challan and invoice are independent series:
// the challan number is assigned when the draft is created; the invoice number at dispatch
// (the supply event), so abandoned drafts never consume a tax-invoice number.
async function nextSeq(orgId: string, series: string, fy: string): Promise<number> {
  const c = await Counter.findOneAndUpdate({ key: `${series}:${orgId}:${fy}` }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return c.get('seq')
}

export async function assignChallanNo(orgId: string, now: Date = new Date()): Promise<string> {
  const fy = financialYear(now)
  return `CH/${fy}/${await nextSeq(orgId, 'challan', fy)}`
}

export async function assignInvoiceNo(orgId: string, now: Date = new Date()): Promise<string> {
  const fy = financialYear(now)
  return `INV/${fy}/${await nextSeq(orgId, 'invoice', fy)}`
}

// Credit notes we issue against client debit notes. MFlow is the only issuer (spec D22). Short FY ("26-27") +
// 4-digit pad keeps it at 13 chars, inside GST's 16-character document-number limit. Assigned at confirmation
// only, so a debit note that is parked or dismissed never consumes a number.
export async function assignCreditNoteNo(orgId: string, now: Date = new Date()): Promise<string> {
  const fy = financialYear(now)
  return `CN/${fy.slice(2)}/${String(await nextSeq(orgId, 'credit_note', fy)).padStart(4, '0')}`
}

// Non-GST credit notes (FirstClub's promotion discounts) run their own series, so the GST CN/ series the CA files
// in GSTR-1 never has a gap where one of these sits.
export async function assignNonGstCreditNoteNo(orgId: string, now: Date = new Date()): Promise<string> {
  const fy = financialYear(now)
  return `FCN/${fy.slice(2)}/${String(await nextSeq(orgId, 'credit_note_non_gst', fy)).padStart(4, '0')}`
}

// ── Tax invoice: the MS series ────────────────────────────────────────────────────────────────────
// One continuous run, NOT reset per financial year and not scoped to a series-per-FY like the others:
// the mill's invoices have run as a single MS#### sequence across years, and the GST return reads them
// that way. Six-digit zero pad per Tahsin (2026-10-13) — the older documents printed four (MS1223), the
// new ones print six (MS001233); same counter, wider pad.
const MS_INVOICE_START = 1233   // the next number after MS1223, the last issued outside MFlow
export const MS_INVOICE_PAD = 6

// $max first, then $inc. $max is idempotent, so this floors a brand-new (or never-used) counter to the
// agreed starting point instead of handing out MS000001 — without needing anyone to remember to run a
// seed script. Once the counter is past the floor the $max is a no-op forever.
export async function assignMsInvoiceNo(orgId: string): Promise<string> {
  const key = `ms_invoice:${orgId}`
  await Counter.updateOne({ key }, { $max: { seq: MS_INVOICE_START - 1 } }, { upsert: true })
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `MS${String(c.get('seq')).padStart(MS_INVOICE_PAD, '0')}`
}
