import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import SystemFlag from '../models/SystemFlag'
import { createTasksForJob } from './taskEngine'
import { stageJobToStep } from '../demo/stageJob'
import { workflowFor } from '../workflows/flour'
import { computeStock } from './stock'
import { assignShortId, childShortId } from './shortId'

export type SpawnOutcome =
  | { ok: true; childJobId: string; shortId: string; startStage: 'milling' | 'packing' }
  | { ok: false; reason: 'not_found' | 'not_completed' | 'no_shortfall' | 'remainder_exists' }

// Spawn a backorder CHILD job for a completed/dispatched job's un-produced remainder. We never reopen
// the completed parent (it may already hold FG lots / challan refs); the remainder is a fresh job
// linked back via parentJobId, scheduled to the same deadline, and pushed onto the parent PO so it
// surfaces on the tracker. Idempotent-safe: returns { ok:false } when the parent is ineligible (not
// finished, no shortfall, or a remainder already exists), so callers can invoke it opportunistically
// (the manual "Produce Remainder" button AND automatically on partial dispatch).
export async function spawnRemainderJob(orgId: string, parentJobId: string, uid: string): Promise<SpawnOutcome> {
  const parent = await ProductionJob.findOne({ _id: parentJobId, orgId })
  if (!parent) return { ok: false, reason: 'not_found' }
  // Eligible once output is final: packing done (completed) or units shipped. Read dispatchState (the
  // authoritative tracker), not just status — a dispatched job reopened from qc_hold keeps
  // dispatchState:'dispatched' while status reverts to in_progress, and still needs a makeup.
  const parentStatus = parent.get('status') as string
  const parentDispatched = parent.get('dispatchState') === 'dispatched'
  if (!['completed', 'dispatched'].includes(parentStatus) && !parentDispatched) return { ok: false, reason: 'not_completed' }
  const shortfall = Number(parent.get('shortfallUnits')) || 0
  if (shortfall <= 0) return { ok: false, reason: 'no_shortfall' }
  if (parent.get('remainderJobId')) return { ok: false, reason: 'remainder_exists' }

  const packG = Number(parent.get('packSizeGrams')) || 0
  // Makeup child inherits its parent's number with a letter suffix (SH-24 -> SH-24a) so the lineage
  // reads at a glance; fall back to a fresh code only if the parent somehow has no short id.
  const parentShort = parent.get('shortId') as string | null
  const shortId = parentShort ? childShortId(parentShort) : await assignShortId(orgId, parent.get('grainVariety'))
  const child = await ProductionJob.create({
    shortId,
    orgId,
    product: parent.get('product'),
    productCategory: parent.get('productCategory'),
    qty: packG ? (shortfall * packG) / 1000 : shortfall, unit: parent.get('unit'),
    priority: parent.get('priority'),
    deliveryDeadline: parent.get('deliveryDeadline'),
    clientName: parent.get('clientName'),
    poNumber: parent.get('poNumber'),
    clientSku: parent.get('clientSku'),
    clientGstin: parent.get('clientGstin'),
    unitSellPrice: parent.get('unitSellPrice') ?? undefined,
    hsn: parent.get('hsn') ?? undefined,
    gstRate: parent.get('gstRate') ?? undefined,
    coo: parent.get('coo'),
    grainVariety: parent.get('grainVariety'),
    // Carry the parent's PO allocation onto the makeup. Without it the dispatch-eligibility filter
    // falls back to the child's own packed count as "ordered", and a PO that already had a partial
    // dispatch (parent's units) would net negative and hide the makeup from Prepare Dispatch.
    sourceAllocations: (parent.get('sourceAllocations') as any[] | undefined)?.map(a => ({
      poNumber: a.poNumber, clientGstin: a.clientGstin, units: a.units,
    })),
    packSizeGrams: packG, targetUnits: shortfall, packForm: parent.get('packForm'),
    productionMode: parent.get('productionMode'),
    outsourced: parent.get('outsourced'),
    parentJobId: parent._id,
    createdBy: uid,
  })
  await createTasksForJob(child._id.toString(), orgId, child.get('productCategory') as string)
  // Where does the makeup start? If leftover intermediate flour covers the shortfall — the shortage
  // was packing-side (pouches ran out, or the shift ended) — skip straight to PACKING so we don't
  // re-mill grain already milled (double-consume). The Fill step draws the leftover flour (and waits
  // at the stock gate if pouches are still short). But if the FLOUR itself was short, leave the full
  // milling→packing graph so the makeup makes more flour.
  const variety = parent.get('grainVariety') as string | undefined
  const needFlourKg = packG > 0 ? (shortfall * packG) / 1000 : 0
  let flourOnHandKg = Infinity // on any lookup error, fall back to the (common) packing-start path
  if (variety && needFlourKg > 0) {
    try { flourOnHandKg = (await computeStock(orgId))[variety]?.onHand ?? 0 }
    catch (err) { console.error('[makeup stock] non-fatal:', err); flourOnHandKg = Infinity }
  }
  const flourShort = needFlourKg > 0 && flourOnHandKg < needFlourKg - 0.01
  const mode = (parent.get('productionMode') as 'in_house' | 'outsourced' | 'repack') ?? 'in_house'
  const packingEntry = workflowFor(mode).find(t => t.stage === 'packing')?.taskType
  if (packingEntry && !flourShort) {
    try { await stageJobToStep(child._id.toString(), packingEntry, 'ready') }
    catch (err) { console.error('[makeup stage] non-fatal:', err) }
  }
  await ProductionJob.findByIdAndUpdate(parent._id, { remainderJobId: child._id })
  // Surface the child on the parent PO's tracker (buildMonitorRows reads createdJobIds).
  const poNumber = parent.get('poNumber')
  if (poNumber) {
    await PoDraft.findOneAndUpdate(
      { orgId, poNumber, status: 'created' },
      { $push: { createdJobIds: child._id } },
    )
  }
  // Resolve the standing shortfall flag for the parent — the remainder is now in production.
  await SystemFlag.updateMany(
    { orgId, type: 'production_shortfall', status: { $in: ['open', 'acknowledged'] }, 'payload.jobId': String(parent._id) },
    { $set: { status: 'resolved', resolvedBy: uid, resolvedAt: new Date() } },
  )
  return { ok: true, childJobId: String(child._id), shortId, startStage: flourShort ? 'milling' : 'packing' }
}
