import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import PoDraft from '../models/PoDraft'
import SystemFlag from '../models/SystemFlag'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { createTasksForJob } from './taskEngine'
import { stageJobToStep } from '../demo/stageJob'
import { workflowFor, blendWorkflow, millingOnlyWorkflow, ProductionMode, TaskTemplate } from '../workflows/flour'
import { computeStock } from './stock'
import { assignShortId, childShortId } from './shortId'
import ProductConfig from '../models/ProductConfig'

// Don't chase a shortfall smaller than one shippable pack — a fractional/tiny remainder isn't worth a
// whole makeup card on the floor. Applied as the minimum spawn increment (see spawnStageMakeup).
export const MAKEUP_FLOOR_UNITS = 1

// A short PARENT job that has (a) handed its shortfall to a makeup child and (b) finished all of its
// OWN tasks is a zombie: it produced/shipped only its survived share and can never reach 'dispatched'
// on its own (the unshipped units live in the child). Mark it 'superseded' so it stops counting as
// active work (in-progress views) and stops blocking PO auto-completion. Idempotent + guarded to
// non-terminal statuses, so it's safe to call on every spawn and every task completion.
export async function maybeSupersedeParent(orgId: string, jobId: unknown): Promise<boolean> {
  if (!jobId) return false
  const job = await ProductionJob.findOne({ _id: jobId as any, orgId }).select('status')
  if (!job || !['pending', 'in_progress'].includes(job.get('status') as string)) return false
  const hasChild = await ProductionJob.exists({ orgId, parentJobId: job._id })
  if (!hasChild) return false
  const openTask = await Task.exists({ orgId, jobId: job._id, status: { $in: ['ready', 'in_progress', 'locked'] } })
  if (openTask) return false
  const r = await ProductionJob.updateOne(
    { _id: job._id, orgId, status: { $in: ['pending', 'in_progress'] } },
    { $set: { status: 'superseded' } },
  )
  return r.modifiedCount > 0
}

export type SpawnReason =
  | 'not_found' | 'not_completed' | 'no_shortfall' | 'no_unit_target' | 'below_floor'
export type SpawnOutcome =
  | { ok: true; childJobId: string; shortId: string; startStage: 'milling' | 'packing'; units: number }
  | { ok: false; reason: SpawnReason }

// Create the backorder CHILD job for `unitsToMake` and its task graph. The child is a fresh job linked
// back via parentJobId, scheduled to the parent's deadline and pushed onto the parent PO's tracker by
// the caller. `startAtPacking` skips the milling→sieving graph and jumps straight to packing — correct
// when the shortfall was packing-side (flour already exists in intermediate stock). A milling/sieving
// shortfall leaves the full graph so the makeup re-mills the flour it never made.
async function createMakeupChild(
  orgId: string, parent: any, unitsToMake: number, startAtPacking: boolean, uid: string,
): Promise<{ childId: string; shortId: string }> {
  const packG = Number(parent.get('packSizeGrams')) || 0
  // Makeup child inherits its parent's number with a letter suffix (SH-24 -> SH-24a) so the lineage
  // reads at a glance. A parent can now spawn SEVERAL children (one per short stage) and chains can
  // nest, so walk the suffix until it's free rather than assuming a single linear chain.
  const parentShort = parent.get('shortId') as string | null
  let shortId = parentShort ? childShortId(parentShort) : await assignShortId(orgId, parent.get('grainVariety'))
  if (parentShort) {
    while (await ProductionJob.exists({ orgId, shortId })) shortId = childShortId(shortId)
  }
  const child = await ProductionJob.create({
    shortId,
    orgId,
    product: parent.get('product'),
    productCategory: parent.get('productCategory'),
    qty: packG ? (unitsToMake * packG) / 1000 : unitsToMake, unit: parent.get('unit'),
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
    packSizeGrams: packG, targetUnits: unitsToMake, packForm: parent.get('packForm'),
    productionMode: parent.get('productionMode'),
    outsourced: parent.get('outsourced'),
    parentJobId: parent._id,
    createdBy: uid,
  })
  await createTasksForJob(child._id.toString(), orgId, child.get('productCategory') as string)
  if (startAtPacking) {
    const mode = (parent.get('productionMode') as 'in_house' | 'outsourced' | 'repack') ?? 'in_house'
    const packingEntry = workflowFor(mode).find(t => t.stage === 'packing')?.taskType
    if (packingEntry) {
      try { await stageJobToStep(child._id.toString(), packingEntry, 'ready') }
      catch (err) { console.error('[makeup stage] non-fatal:', err) }
    }
  }
  return { childId: String(child._id), shortId }
}

// Eager, cumulative makeup. Called when a production STAGE completes with `survivedUnits` — the units
// that made it through that stage. The shortfall is measured against the ORIGINAL target and against
// what's ALREADY been sent to makeup, so each short stage spawns only its new increment: a job that
// mills 55/100 spawns 45, then codes 35/100 spawns only the further 20 (not another 65). We never
// reopen the parent — it keeps flowing at the reduced quantity; the balance rides the child.
// Idempotent: a stage whose cumulative shortfall is already covered spawns nothing (increment 0).
export async function spawnStageMakeup(
  orgId: string, jobId: string, survivedUnits: number, startAtPacking: boolean, uid: string,
): Promise<SpawnOutcome> {
  const parent = await ProductionJob.findOne({ _id: jobId, orgId })
  if (!parent) return { ok: false, reason: 'not_found' }
  const targetUnits = Number(parent.get('targetUnits')) || 0
  // Makeup is unit-based; kg-only intermediate/milling-to-stock jobs have no unit target and opt out.
  if (targetUnits <= 0) return { ok: false, reason: 'no_unit_target' }

  const cumulativeShort = Math.max(0, Math.round(targetUnits - survivedUnits))
  const already = Number(parent.get('makeupSpawnedUnits')) || 0
  const increment = cumulativeShort - already
  if (increment < MAKEUP_FLOOR_UNITS) return { ok: false, reason: 'below_floor' }

  const { childId, shortId } = await createMakeupChild(orgId, parent, increment, startAtPacking, uid)

  // Book the increment + link the child. remainderJobId records the FIRST child only (back-compat
  // with the owesMakeup checks in poMonitor/poExpiry).
  const set: Record<string, unknown> = parent.get('remainderJobId') ? {} : { remainderJobId: childId }
  await ProductionJob.findByIdAndUpdate(parent._id, {
    $inc: { makeupSpawnedUnits: increment },
    $push: { makeupChildJobIds: childId },
    ...(Object.keys(set).length ? { $set: set } : {}),
  })
  // Surface the child on the parent PO's tracker (buildMonitorRows reads createdJobIds).
  const poNumber = parent.get('poNumber')
  if (poNumber) {
    await PoDraft.findOneAndUpdate(
      { orgId, poNumber, status: 'created' },
      { $push: { createdJobIds: childId } },
    )
  }
  // Resolve the standing shortfall flag for the parent — the remainder is now in production.
  await SystemFlag.updateMany(
    { orgId, type: 'production_shortfall', status: { $in: ['open', 'acknowledged'] }, 'payload.jobId': String(parent._id) },
    { $set: { status: 'resolved', resolvedBy: uid, resolvedAt: new Date() } },
  )
  // If the parent already finished all its own tasks (short caught at the final stage / dispatch), it's
  // now a handed-off zombie — supersede it. If it still has downstream tasks, this is a no-op and the
  // supersede fires later when its last task completes (taskEngine.completeTask hook).
  await maybeSupersedeParent(orgId, parent._id)
  return { ok: true, childJobId: childId, shortId, startStage: startAtPacking ? 'packing' : 'milling', units: increment }
}

// A makeup child can only usefully "start at milling" if its own resolved task graph actually has a
// pre-packing production/inspection stage (milling, sieving, or inbound) to stage into. Mirrors
// createTasksForJob's own template selection (millingOnly / blend / mode) so this stays correct for
// every production mode without hardcoding any of them — no mode is special-cased here, we just look
// at whatever graph that mode/config combination actually produces:
//  - plan-driven in-house flour (packingOnlyWorkflow) has NO milling/sieving/inbound stage at all —
//    production is off-graph now (the daily Mill Plan), so there's nothing upstream of packing to
//    re-do; a flour-short makeup can only start at packing (the shared pool being short is the
//    manager's cue to plan more milling, not this job's to re-mill).
//  - blend (blendWorkflow) keeps its sieving-stage moisture gate wired to blender_blend_mix — a real
//    pre-packing production step — so it's untouched.
//  - outsourced/repack keep their inbound incoming-goods inspection — untouched.
//  - millingOnly (make-to-stock) IS the milling+sieving graph — untouched.
async function childHasPrePackingStage(orgId: string, parent: any): Promise<boolean> {
  const mode: ProductionMode =
    (parent.get('productionMode') as ProductionMode) ?? (parent.get('outsourced') ? 'outsourced' : 'in_house')
  const pcfg = await ProductConfig.findOne({ orgId, productKey: parent.get('grainVariety') }).select('productType').lean()
  const template: TaskTemplate[] = parent.get('millingOnly')
    ? millingOnlyWorkflow
    : (pcfg as any)?.productType === 'blend' ? blendWorkflow : workflowFor(mode)
  return template.some(t => t.stage !== 'packing' && t.stage !== 'dispatch')
}

// Terminal makeup for a completed/dispatched job's un-produced remainder — the manual "Produce
// Remainder" button and the dispatch-time safety net. Kept for those callers; the per-stage triggers
// (taskEngine) now spawn most makeups earlier, so by dispatch this usually finds nothing left to do
// (increment 0). Never reopens the parent. Delegates to the same cumulative core, so it can't
// double-spawn what the stages already covered.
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

  const targetUnits = Number(parent.get('targetUnits')) || 0
  const survivedUnits = targetUnits - shortfall
  // Where does the makeup start? If leftover intermediate flour covers the outstanding increment — the
  // shortage was packing-side — skip straight to PACKING so we don't re-mill grain already milled. If
  // the FLOUR itself was short, leave the full milling→packing graph.
  const packG = Number(parent.get('packSizeGrams')) || 0
  const already = Number(parent.get('makeupSpawnedUnits')) || 0
  const increment = shortfall - already
  const needFlourKg = packG > 0 ? (increment * packG) / 1000 : 0
  const variety = parent.get('grainVariety') as string | undefined
  let flourOnHandKg = Infinity // on any lookup error, fall back to the (common) packing-start path
  if (variety && needFlourKg > 0) {
    try { flourOnHandKg = (await computeStock(orgId))[variety]?.onHand ?? 0 }
    catch (err) { console.error('[makeup stock] non-fatal:', err); flourOnHandKg = Infinity }
  }
  const flourShort = needFlourKg > 0 && flourOnHandKg < needFlourKg - 0.01
  // flourShort alone would normally mean "leave the full milling→packing graph" (startAtPacking=false).
  // But that's only meaningful if the child's own resolved graph HAS a pre-packing production stage to
  // fall back into — a plan-driven in-house flour job (packingOnlyWorkflow) does not, so a flour-short
  // makeup for one must still start at packing (see childHasPrePackingStage).
  const startAtPacking = flourShort ? !(await childHasPrePackingStage(orgId, parent)) : true
  return spawnStageMakeup(orgId, parentJobId, survivedUnits, startAtPacking, uid)
}

// ── voiding a makeup child ─────────────────────────────────────────────────────────────────────────
// A makeup child spawned off a wrong figure (e.g. a mistyped milled amount) is a phantom job. Voiding
// it cancels the child, drops its floor tasks, and — crucially — REVERSES the parent's makeup
// accounting so the parent no longer "remembers" spawning those units. Refuses if the child has
// already produced anything (real work would be erased). Manager-authorized at the route layer.

export interface VoidableChild {
  _id: string; shortId: string | null; product: string | null; grainVariety: string | null
  targetUnits: number | null; deliveryDeadline: Date | null; clientName: string | null
  parentShortId: string | null; hasProduction: boolean
}

// True if this job has any recorded production — a sieved sub-lot, a pack tally, or grain actually put
// through the mill. A done task with no such artifact (an auto/phantom completion) does NOT count.
async function childHasProduction(orgId: string, jobId: any): Promise<boolean> {
  const [lot, tally, run] = await Promise.all([
    SubLot.exists({ orgId, jobId }),
    PackTally.exists({ orgId, jobId }),
    MillRun.findOne({ orgId, jobId }).select('hopperLoads').lean(),
  ])
  const milled = !!run && (((run as any).hopperLoads as Array<{ kg?: number }> | undefined) ?? []).some(l => (Number(l.kg) || 0) > 0)
  return !!lot || !!tally || milled
}

// Active makeup children (a real parent link + still in production), each flagged voidable-or-not.
export async function listMakeupChildren(orgId: string): Promise<VoidableChild[]> {
  const children = await ProductionJob.find({
    orgId, parentJobId: { $exists: true, $ne: null }, status: { $in: ['pending', 'in_progress'] },
  }).select('shortId product grainVariety targetUnits deliveryDeadline clientName parentJobId').sort({ deliveryDeadline: 1 }).lean()
  if (!children.length) return []

  const parents = await ProductionJob.find({ _id: { $in: children.map((c: any) => c.parentJobId) } }).select('shortId').lean()
  const parentShort = new Map(parents.map((p: any) => [String(p._id), p.shortId ?? null]))

  const ids = children.map((c: any) => c._id)
  const [lots, tallies, runs] = await Promise.all([
    SubLot.find({ orgId, jobId: { $in: ids } }).select('jobId').lean(),
    PackTally.find({ orgId, jobId: { $in: ids } }).select('jobId').lean(),
    MillRun.find({ orgId, jobId: { $in: ids } }).select('jobId hopperLoads').lean(),
  ])
  const produced = new Set<string>([...lots, ...tallies].map((x: any) => String(x.jobId)))
  for (const r of runs as any[]) if (((r.hopperLoads ?? []) as Array<{ kg?: number }>).some(l => (Number(l.kg) || 0) > 0)) produced.add(String(r.jobId))

  return children.map((c: any) => ({
    _id: String(c._id), shortId: c.shortId ?? null, product: c.product ?? null, grainVariety: c.grainVariety ?? null,
    targetUnits: c.targetUnits ?? null, deliveryDeadline: c.deliveryDeadline ?? null, clientName: c.clientName ?? null,
    parentShortId: parentShort.get(String(c.parentJobId)) ?? null,
    hasProduction: produced.has(String(c._id)),
  }))
}

export type VoidReason = 'not_found' | 'not_makeup_child' | 'not_voidable' | 'has_production'

// Mechanical cancellation cleanup shared by the manual void, the per-job cancel AND the PO-close cascade.
// Marks the job cancelled, EXPIRES its still-open floor tasks (so no dead cards linger on the floor), and
// — for a makeup child — REVERSES the parent's makeup accounting so the parent no longer counts these
// units as spawned. Resolves the job's standing alarms and writes an audit row. NO guards: the caller
// decides eligibility (void refuses a child with production; close accepts the short unconditionally).
// SNAPSHOTS the prior job + per-task status into `statusBeforeExpiry` so the whole cancel is reversible
// by reopenCancelledJob — the previous behaviour lost the pre-cancel state and left no way back.
export async function cancelJobWithCleanup(orgId: string, job: any, uid: string, reason: string): Promise<void> {
  const now = new Date()
  const prevStatus = job.get('status') as string
  const units = Number(job.get('targetUnits')) || 0

  job.set({ status: 'cancelled', statusBeforeExpiry: prevStatus, closedReason: reason, closedBy: uid, closedAt: now })
  await job.save()

  // Drop its floor tasks (queue only shows ready/in_progress; expired is a valid non-active state).
  // Pipeline update snapshots each task's own prior status into statusBeforeExpiry for a faithful reopen.
  await Task.updateMany(
    { orgId, jobId: job._id, status: { $in: ['locked', 'ready', 'in_progress', 'blocked'] } },
    [{ $set: { statusBeforeExpiry: '$status', status: 'expired' } }],
    { updatePipeline: true },
  )

  // Reverse the parent's makeup accounting so it doesn't still count these units as spawned. No-op for a
  // non-makeup job (no parentJobId).
  const parentId = job.get('parentJobId')
  if (parentId) {
    const parent = await ProductionJob.findOne({ _id: parentId, orgId })
    if (parent) {
      parent.set('makeupSpawnedUnits', Math.max(0, (Number(parent.get('makeupSpawnedUnits')) || 0) - units))
      const remaining = ((parent.get('makeupChildJobIds') as any[]) ?? []).filter(id => String(id) !== String(job._id))
      parent.set('makeupChildJobIds', remaining)
      if (String(parent.get('remainderJobId')) === String(job._id)) parent.set('remainderJobId', remaining[0] ?? undefined)
      await parent.save()
    }
  }

  // Clear any standing alarms for the cancelled job, then audit.
  await SystemFlag.updateMany(
    { orgId, 'payload.jobId': String(job._id), status: { $in: ['open', 'acknowledged'] } },
    { $set: { status: 'resolved', resolvedBy: uid, resolvedAt: now } },
  )
  await ConfigAuditLog.create({
    orgId, scope: 'job', key: String(job._id), param: 'status',
    oldValue: prevStatus, newValue: 'cancelled', changedBy: uid, reason,
  })
}

// Void one makeup child. Throws a VoidReason-coded Error on any guard failure so the route can map it.
export async function voidMakeupChild(orgId: string, jobId: string, uid: string, reason: string): Promise<void> {
  const job = await ProductionJob.findOne({ _id: jobId, orgId })
  if (!job) throw new Error('not_found')
  if (!job.get('parentJobId')) throw new Error('not_makeup_child')
  if (!['pending', 'in_progress'].includes(job.get('status') as string)) throw new Error('not_voidable')
  if (await childHasProduction(orgId, job._id)) throw new Error('has_production')
  await cancelJobWithCleanup(orgId, job, uid, reason)
}

// Inverse of cancelJobWithCleanup: bring a cancelled job back to life from its snapshot. Restores the
// job's prior status, un-expires each task to the status it held before the cancel (recomputing readyAt),
// and — for a makeup child — RE-APPLIES the parent's makeup accounting the cancel had reversed. Throws a
// coded Error the route maps to HTTP. Only reversible if the cancel ran through cancelJobWithCleanup
// (which writes statusBeforeExpiry); a job cancelled before snapshots existed has no restore point.
export async function reopenCancelledJob(orgId: string, jobId: string, uid: string): Promise<void> {
  const job = await ProductionJob.findOne({ _id: jobId, orgId })
  if (!job) throw new Error('not_found')
  if (job.get('status') !== 'cancelled') throw new Error('not_cancelled')
  const prior = job.get('statusBeforeExpiry') as string | undefined
  if (!prior) throw new Error('no_snapshot')
  const now = new Date()

  job.set({ status: prior })
  job.set('statusBeforeExpiry', undefined)
  job.set('closedReason', undefined); job.set('closedBy', undefined); job.set('closedAt', undefined)
  await job.save()

  // Restore every task the cancel expired, back to its own snapshotted status.
  const tasks = await Task.find({ orgId, jobId: job._id, status: 'expired', statusBeforeExpiry: { $exists: true, $ne: null } })
  for (const t of tasks) {
    const tp = t.get('statusBeforeExpiry') as string
    t.set('status', tp); t.set('statusBeforeExpiry', undefined)
    if (tp === 'ready') t.set('readyAt', now)
    await t.save()
  }

  // Re-apply the makeup accounting the cancel reversed (mirror of cancelJobWithCleanup). No-op for a
  // non-makeup job. Idempotent: only re-adds the child link if it's currently absent.
  const parentId = job.get('parentJobId')
  if (parentId) {
    const parent = await ProductionJob.findOne({ _id: parentId, orgId })
    if (parent) {
      const units = Number(job.get('targetUnits')) || 0
      const kids = ((parent.get('makeupChildJobIds') as any[]) ?? []).map(String)
      if (!kids.includes(String(job._id))) parent.set('makeupChildJobIds', [...(parent.get('makeupChildJobIds') as any[] ?? []), job._id])
      parent.set('makeupSpawnedUnits', (Number(parent.get('makeupSpawnedUnits')) || 0) + units)
      if (!parent.get('remainderJobId')) parent.set('remainderJobId', job._id)
      await parent.save()
    }
  }

  await ConfigAuditLog.create({
    orgId, scope: 'job', key: String(job._id), param: 'status',
    oldValue: 'cancelled', newValue: prior, changedBy: uid, reason: 'reopen',
  })
}
