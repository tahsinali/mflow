import Counter from '../models/Counter'

// Indian financial year (Apr–Mar), in IST, formatted "YYYY-YY".
export function financialYear(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  const y = ist.getUTCFullYear()
  const m = ist.getUTCMonth() // 0=Jan
  const startYear = m >= 3 ? y : y - 1 // Apr (3) starts the FY
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`
}

// Atomic per (org, FY) sequence shared by challan + invoice so the same shipment carries the same number.
export async function assignChallanNumbers(orgId: string, now: Date = new Date()): Promise<{ challanNo: string; invoiceNo: string }> {
  const fy = financialYear(now)
  const key = `challan:${orgId}:${fy}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  const seq = c.get('seq')
  return { challanNo: `CH/${fy}/${seq}`, invoiceNo: `INV/${fy}/${seq}` }
}
