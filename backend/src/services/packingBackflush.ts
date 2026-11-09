import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import MaterialBom from '../models/MaterialBom'
import MaterialLedger from '../models/MaterialLedger'

// Packing stock follows dispatches, not the floor: a shipped pack took its pouch and labels with it. The last pack
// tally was logged at this moment (jobs are being deprecated, Tahsin 2026-11-09); a challan dispatched before it had
// its packing deducted by the job's tally, so it is never touched here.
export const PACKING_BACKFLUSH_FROM = new Date('2026-09-26T13:35:37Z')

// Bring one challan's packing deductions in line with what it says shipped. Safe to run any number of times: it
// posts only the difference from the rows already on the ledger for this challan, so an amend corrects itself and a
// retry adds nothing. A line naming a job is skipped (its tally already deducted). Never blocks, and stock may go
// negative: the goods already left, and a negative on-hand is the signal a count is due.
export async function syncChallanPacking(orgId: string, challanId: unknown): Promise<void> {
  const c = await Challan.findOne({ _id: challanId, orgId }).select('status isTest dispatchedAt lines packingPrepaid').lean() as any
  if (!c || c.isTest || !(DISPATCHED_STATUSES as readonly string[]).includes(c.status)) return
  const at = c.dispatchedAt ? new Date(c.dispatchedAt) : new Date()
  if (at < PACKING_BACKFLUSH_FROM) return

  // Units already paid for by a job's tally (packed before the cutover, shipped after).
  const prepaid = new Map<string, number>()
  for (const p of c.packingPrepaid ?? []) prepaid.set(p.clientSku, (prepaid.get(p.clientSku) ?? 0) + (Number(p.units) || 0))

  const unitsBySku = new Map<string, number>()
  for (const l of c.lines ?? []) {
    if (l.jobId || !l.clientSku) continue
    unitsBySku.set(l.clientSku, (unitsBySku.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
  }
  const boms = await MaterialBom.find({ orgId, productSku: { $in: [...unitsBySku.keys()] } }).select('productSku lines').lean() as any[]
  const want = new Map<string, number>()
  for (const b of boms) {
    const units = Math.max(0, (unitsBySku.get(b.productSku) ?? 0) - (prepaid.get(b.productSku) ?? 0))
    for (const l of b.lines ?? []) {
      if (l.isDefault === false) continue
      const id = String(l.materialId)
      want.set(id, (want.get(id) ?? 0) - Math.round(Number(l.qty) * units))
    }
  }

  const posted = await MaterialLedger.find({ orgId, challanId: c._id }).select('materialId delta').lean() as any[]
  const have = new Map<string, number>()
  for (const r of posted) have.set(String(r.materialId), (have.get(String(r.materialId)) ?? 0) + Number(r.delta))

  const rows = [...new Set([...want.keys(), ...have.keys()])]
    .map(materialId => ({ materialId, delta: (want.get(materialId) ?? 0) - (have.get(materialId) ?? 0) }))
    .filter(r => r.delta !== 0)
    .map(r => ({
      orgId, materialId: r.materialId, delta: r.delta, challanId: c._id,
      // Dated when the goods left, so as-of valuation and monthly usage land in the right period.
      reason: r.delta < 0 ? 'consumption' : 'adjustment', createdBy: 'packing-backflush', createdAt: at,
    }))
  if (rows.length) await MaterialLedger.insertMany(rows)
}
