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
