import Task from '../models/Task'
import User from '../models/User'
import ProductionJob from '../models/ProductionJob'
import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import { subLotKg } from './subLotKg'
import PackTally from '../models/PackTally'
import { workflowFor, ProductionMode, blendWorkflow, millingOnlyWorkflow } from '../workflows/flour'
import ConfigAuditLog from '../models/ConfigAuditLog'
import Organization from '../models/Organization'
import { computeStageDueDates, SchedulingSettings } from './scheduling'
import { holidayDates } from './attendanceCalendar'
import { expectedMinutesFor, loadDurationOverrides, unitBasisFor } from './durations'
import { consumeInHouseMilling, consumeDeclaredForRun, reconcileInHouseConsumption, consumeBlend, drawBoughtInFlourFallback } from './rawConsumption'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import { emitFlag } from './flags'
import SystemFlag from '../models/SystemFlag'
import { categoriesForTask, leftoverDelta } from './materials'
import { recordProduction } from './finishedGoods'
import ProductConfig from '../models/ProductConfig'
import { drawIntermediateFefo } from './intermediateConsumption'
import { packsPerCarton } from './cartonConfig'
import { releaseTaskConsumption } from './reopenRelease'
import { provisionBlendComponents } from './provisionMilling'

const GATING_TASK_TYPES = new Set([
  'qm_grain_inspection',
  // Intermediate Goods Quality Check — the sole pre-packing quality gate (QC Gate 1 removed).
  'qm_flour_moisture_test',
  // Outsourced flow: incoming-goods inspection is the pre-packing gate (replaces the above).
  'qm_incoming_goods_check',
  // Packing-line quality gates: a fail quarantines the job (qc_hold).
  'qm_metal_detection',
  'qm_qc_gate_2',
  // Phase 2B: the QC Gate + Metal-Detection CCP are folded onto the terminal Pack card. It is now BOTH
  // terminal (books FG on pass) AND gating (a fail quarantines the job). The FG-rollup branch below is
  // guarded on result!=='fail' so a fail sets qc_hold here without booking finished goods.
  'packer_box_and_carton',
])

// Task types that participate in a consolidated per-variety run (miller host + siever sequence).
// completeMergedRun only operates on these — their side-effects derive from collections
// (MillRun/SubLot), not from per-task completionData, so a force-completed sibling is safe.
const CONSOLIDATABLE_TASK_TYPES = new Set([
  'miller_milling',
  'siever_sieve_setup',
  'siever_sieve_run', 'siever_log_choker', 'siever_clean_sieve_post_run',
])

// True if the job's SKU is packed in a pre-printed pouch (→ no separate label-application step).
// Unknown SKU / no BOM → false (include the label step; jars & blank pouches all need labels).
async function jobUsesPrintedPouch(orgId: string, clientSku?: string | null): Promise<boolean> {
  if (!clientSku) return false
  const bom = await MaterialBom.findOne({ orgId, productSku: clientSku }).lean()
  const matIds = ((bom?.lines ?? []) as { materialId: unknown }[]).map(l => l.materialId)
  if (!matIds.length) return false
  return (await PackingMaterial.countDocuments({ orgId, _id: { $in: matIds }, category: 'printed_pouch' })) > 0
}

export async function createTasksForJob(jobId: string, orgId: string, productCategory: string) {
  // Backward-schedule per-stage due dates from the job's dispatch date (deliveryDeadline).
  const job = await ProductionJob.findById(jobId)
  const org = await Organization.findOne({ slug: orgId })
  // Fill method (machine|manual) comes from the product config; stamped on the fill task so the
  // matching fill specialists are ranked to it (WS-6 21b).
  const pcfg = await ProductConfig.findOne({ orgId, productKey: job?.get('grainVariety') })
  const fillMethod = pcfg?.get('machineFilled') ? 'machine' : 'manual'

  // Production mode selects the task graph (in-house mill / outsourced / repack). Fall back to the
  // legacy `outsourced` boolean for any job created before productionMode existed.
  const mode: ProductionMode =
    (job?.get('productionMode') as ProductionMode) ?? (job?.get('outsourced') ? 'outsourced' : 'in_house')
  // A blend variety (ProductConfig.productType==='blend') uses the assembly-blend graph instead of the
  // mode's mill/repack/outsourced graph. pcfg is already loaded above for fillMethod. A millingOnly job
  // (make-to-stock demand provisioning) is never a blend — check it first.
  let template = job?.get('millingOnly')
    ? millingOnlyWorkflow
    : pcfg?.get('productType') === 'blend' ? blendWorkflow : workflowFor(mode)
  // Stickering (packer_apply_labels) applies to every job EXCEPT printed-pouch jobs (pre-printed, so
  // no separate label step). Drop it here; fill's dep on it is then dropped by the .filter(Boolean) below.
  if (await jobUsesPrintedPouch(orgId, job?.get('clientSku'))) {
    template = template.filter(t => t.taskType !== 'packer_apply_labels')
  }
  const s = org?.get('settings') as any
  let dueByStage: Record<string, Date> | null = null
  let rushClamped = false
  if (job?.deliveryDeadline && s) {
    const sched: SchedulingSettings = {
      leadTimeOffsetDays: s.leadTimeOffsetDays ?? { milling: 2, sieving: 2, packing: 1, dispatch: 0 },
      weeklyOffDays: s.weeklyOffDays ?? [0],
      holidays: [...holidayDates(s)],
    }
    const result = computeStageDueDates(job.deliveryDeadline, sched, new Date())
    dueByStage = result.dueByStage
    rushClamped = result.rushClamped
  }

  const durationOverrides = await loadDurationOverrides(orgId)
  const createdTasks = await Task.insertMany(
    template.map(t => {
      const basis = unitBasisFor(t.taskType)
      const vol = basis === 'kg' ? (Number(job?.get('qty')) || 0)
                : basis === 'units' ? (Number(job?.get('targetUnits')) || 0)
                : 0
      return {
        orgId,
        jobId,
        taskType: t.taskType,
        roleRequired: t.roleRequired,
        sequence: t.sequence,
        status: 'locked',
        dependsOn: [],
        startsAfter: t.startsAfter,
        completionData: {},
        dueDate: dueByStage ? dueByStage[t.stage] : undefined,
        volume: vol,
        unitBasis: basis,
        expectedMinutes: expectedMinutesFor(t.taskType, vol, durationOverrides, t.taskType === 'packer_fill_pouches' ? fillMethod : undefined),
        ...(t.taskType === 'packer_fill_pouches' ? { fillMethod } : {}),
      }
    })
  )

  // Build taskType → _id map
  const typeToId = new Map(createdTasks.map(t => [t.taskType, t._id]))

  // Wire dependencies
  for (let i = 0; i < template.length; i++) {
    const depIds = template[i].dependsOn
      .map(depType => typeToId.get(depType))
      .filter(Boolean)

    await Task.findByIdAndUpdate(createdTasks[i]._id, { dependsOn: depIds })
  }

  // Unlock tasks with no dependencies (root tasks)
  const rootTasks = createdTasks.filter((_, i) => template[i].dependsOn.length === 0)
  for (const task of rootTasks) {
    await Task.findByIdAndUpdate(task._id, { status: 'ready', readyAt: new Date() })
  }

  if (rushClamped) {
    await ProductionJob.findByIdAndUpdate(jobId, { rushClamped: true })
  }

  // Demand provisioning: a blend job mills no flour itself, so create milling-only jobs for its short
  // component flours (up front, so they have lead time). Non-fatal + guarded to blends only; the
  // milling-only jobs are productType 'milled' so this never recurses. (pcfg loaded above.)
  if (pcfg?.get('productType') === 'blend') {
    try {
      const { created } = await provisionBlendComponents(orgId, jobId, job?.get('createdBy') ?? 'system')
      for (const mjId of created) await createTasksForJob(mjId, orgId, 'flour')
    } catch (err) { console.error('[provision blend] non-fatal:', err) }
  }

  return createdTasks
}

// Recompute per-stage due dates for a job's not-yet-done tasks from its CURRENT deliveryDeadline.
// Used when a manager corrects the dispatch date on an already-created PO — the same backward
// schedule createTasksForJob applies at creation, re-run so the floor sees consistent due dates.
// Done tasks are historical and left untouched.
export async function rescheduleJobTasks(jobId: string, orgId: string): Promise<void> {
  const job = await ProductionJob.findById(jobId)
  if (!job?.deliveryDeadline) return
  const org = await Organization.findOne({ slug: orgId })
  const s = org?.get('settings') as any
  if (!s) return
  const pcfg = await ProductConfig.findOne({ orgId, productKey: job.get('grainVariety') })
  const mode: ProductionMode =
    (job.get('productionMode') as ProductionMode) ?? (job.get('outsourced') ? 'outsourced' : 'in_house')
  let template = job.get('millingOnly')
    ? millingOnlyWorkflow
    : pcfg?.get('productType') === 'blend' ? blendWorkflow : workflowFor(mode)
  if (await jobUsesPrintedPouch(orgId, job.get('clientSku'))) {
    template = template.filter(t => t.taskType !== 'packer_apply_labels')
  }
  const sched: SchedulingSettings = {
    leadTimeOffsetDays: s.leadTimeOffsetDays ?? { milling: 2, sieving: 2, packing: 1, dispatch: 0 },
    weeklyOffDays: s.weeklyOffDays ?? [0],
    holidays: [...holidayDates(s)],
  }
  const { dueByStage, rushClamped } = computeStageDueDates(job.deliveryDeadline, sched, new Date())
  const stageByType = new Map(template.map(t => [t.taskType, t.stage]))
  const tasks = await Task.find({ jobId: job._id, status: { $ne: 'done' } })
  for (const t of tasks) {
    const stage = stageByType.get(t.get('taskType') as string)
    const due = stage ? dueByStage[stage] : undefined
    if (due) { t.set('dueDate', due); await t.save() }
  }
  if (job.get('rushClamped') !== rushClamped) await ProductionJob.findByIdAndUpdate(job._id, { rushClamped })
}

// Role/eligibility is validated by the route before this is called (some tasks — e.g.
// dispatch — are claimable by more than one role), so the atomic claim guards only
// status + unclaimed.
export async function startTask(taskId: string, userId: string, userName: string, orgId: string) {
  // Traceability: record WHO claimed the step. Prefer the token's displayName; if it's blank (a user
  // without the displayName claim on their token), resolve it from the User record so the trace report
  // always shows a name instead of an empty "By:". Covers both the Start button and the ribbon quick
  // action (which starts the task before completing it).
  let operatorName = (userName || '').trim()
  if (!operatorName) {
    const u = await User.findOne({ firebaseUid: userId }).select('displayName').lean()
    operatorName = ((u?.displayName as string | undefined) ?? '').trim()
  }
  const updated = await Task.findOneAndUpdate(
    {
      _id: taskId,
      orgId,
      status: 'ready',
      assignedTo: { $exists: false },
    } as any,
    {
      $set: {
        status: 'in_progress',
        assignedTo: userId,
        assignedToName: operatorName,
        startedAt: new Date(),
      }
    },
    { new: true }
  )
  if (!updated) throw new Error('Task not available or already claimed')

  // Start-gate: unlock same-job tasks that were waiting for THIS task type to start
  // (e.g. sieve setup unlocks when milling starts), provided their deps are already done.
  const jobTasks = await Task.find({ jobId: updated.jobId })
  const doneIds = new Set(jobTasks.filter(t => t.status === 'done').map(t => t._id.toString()))
  for (const jt of jobTasks) {
    if (jt.status !== 'locked' || jt.get('startsAfter') !== updated.taskType) continue
    if (jt.dependsOn.every(depId => doneIds.has(depId.toString()))) {
      await Task.findByIdAndUpdate(jt._id, { status: 'ready', readyAt: new Date() })
    }
  }
}

export async function completeTask(taskId: string, completionData: Record<string, unknown>, userId: string, userName: string, opts: { skipMillRollup?: boolean; merged?: boolean } = {}) {
  const task = await Task.findById(taskId)
  if (!task) throw new Error('Task not found')
  if (task.assignedTo !== userId) throw new Error('Not assigned to you')
  if (task.status !== 'in_progress') throw new Error('Task is not in progress')

  // Milling host task: cannot complete while any machine is still active.
  if (task.taskType === 'miller_milling') {
    const runs = await MillRun.find({ orgId: task.orgId, jobId: task.jobId })
    if (runs.length === 0 || runs.some(r => (r.get('status') as string) !== 'done')) {
      throw new Error('Mill runs not all done')
    }
  }

  const now = new Date()
  const durationMinutes = task.startedAt
    ? Math.round((now.getTime() - task.startedAt.getTime()) / 60000)
    : 0

  const updated = await Task.findOneAndUpdate(
    { _id: taskId, status: 'in_progress', assignedTo: userId },
    { $set: { status: 'done', completedAt: now, durationMinutes, completionData } }
  )
  if (!updated) throw new Error('Task completion failed — state changed concurrently')

  const nextRoles = await applyCompletionEffects(task, completionData, userId, now, opts)
  // If this job already handed a shortfall to a makeup child and this was its last open task, it's a
  // handed-off zombie — retire it to 'superseded' so it stops reading as in-progress / blocking PO close.
  try { const { maybeSupersedeParent } = await import('./makeup'); await maybeSupersedeParent(task.orgId, task.jobId) }
  catch (e) { console.error('[supersede] non-fatal:', e) }
  // De-dup roles of the steps this completion unlocked — drives the "forwarded to X" toast.
  return { completedRole: String(task.get('roleRequired')), nextRoles: [...new Set(nextRoles)] }
}

// M6: the Challan dispatch action completes a job's dispatch task directly (logistics live on the
// Challan, not on task completionData). Idempotent: only flips a not-yet-done dispatch task.
export async function completeDispatchTask(orgId: string, jobId: string, userId: string): Promise<void> {
  await Task.findOneAndUpdate(
    { orgId, jobId, taskType: 'dispatcher_dispatch', status: { $ne: 'done' } },
    { $set: { status: 'done', completedBy: userId, completedAt: new Date() } },
  )
  // The Challan dispatch action skips applyCompletionEffects, so fire repack/outsourced
  // declare+draw consumption here too (idempotent — consumeDeclaredForRun no-ops if already drawn).
  // For repack this is a safety net only (fill already consumed); outsourced draws here. Non-fatal.
  try {
    const j = await ProductionJob.findById(jobId).select('targetUnits packSizeGrams productionMode').lean()
    if (j && (j.productionMode === 'repack' || j.productionMode === 'outsourced')) {
      const runKg = ((Number(j.targetUnits) || 0) * (Number(j.packSizeGrams) || 0)) / 1000
      await consumeDeclaredForRun(orgId, jobId, runKg, userId)
    }
  } catch (err) { console.error('[consumeDeclaredForRun:challan] non-fatal:', err) }
  // Defense-in-depth: surface any in_house job that dispatched without recording grain consumption.
  try { await reconcileInHouseConsumption(orgId, jobId, userId) } catch (err) { console.error('[reconcileInHouseConsumption] non-fatal:', err) }
}

// Mongoose document type for a Task (inferred from the model's query results).
type TaskDoc = Awaited<ReturnType<typeof Task.find>>[number]

// Post-completion side-effects for a single job's task: the milledTotalKg rollup,
// box/carton FG rollup, dispatch, batch-code, the gating qc_hold early-return, and the
// dependency-unlock loop. Extracted from completeTask so merged-run fan-out can reuse it.
// A gating fail returns early (after setting qc_hold) so the unlock loop does not run.
async function applyCompletionEffects(
  task: TaskDoc, completionData: Record<string, unknown>, userId: string, now: Date,
  opts: { skipMillRollup?: boolean; merged?: boolean } = {},
): Promise<string[]> {
  // Milling host task: milled total = sum of all hopper loads across this job's mill-runs. Suppressed
  // for a consolidated run (skipMillRollup) — completeMergedRun apportions the total across the pooled
  // jobs pro-rata instead, so the lead doesn't record/consume the whole pool.
  if (task.taskType === 'miller_milling' && !opts.skipMillRollup) {
    const runs = await MillRun.find({ orgId: task.orgId, jobId: task.jobId })
    const milledTotalKg = runs.reduce(
      (sum, r) => sum + (r.get('hopperLoads') as Array<{ kg: number }>).reduce((a, l) => a + l.kg, 0),
      0
    )
    await ProductionJob.findByIdAndUpdate(task.jobId, { milledTotalKg })
    try { await consumeInHouseMilling(task.orgId, String(task.jobId), userId) }
    catch (err) { console.error('[consumeInHouseMilling] non-fatal:', err) }
  }

  // Assembly-blend step: draw the additive components from raw stock (intermediate draw is derived in
  // computeStock). Non-fatal — a consumption fault can't block the blend's completion.
  if (task.taskType === 'blender_blend_mix') {
    try { await consumeBlend(task.orgId, String(task.jobId), userId) }
    catch (err) { console.error('[consumeBlend] non-fatal:', err) }
  }

  // Box & Carton: finished-goods rollup from this job's Pack-card tally entries. Skipped on a folded-QC
  // FAIL (result==='fail') — the gating block below quarantines the job (qc_hold) instead of booking FG.
  if (task.taskType === 'packer_box_and_carton' && completionData.result !== 'fail') {
    const tallies = await PackTally.find({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_box_and_carton' })
    const packedUnits = tallies.reduce((s, t) => s + (t.get('count') as number), 0)
    // W4: the merged Pack card enters SEALED POUCHES as `count` and TOTAL CARTONS as a single figure
    // (completionData.cartonCount) — sealed and cartons are independent quantities that reconcile via
    // packs-per-carton. In-flight jobs use the old BoxCartonForm, which stamps `cartons` on each tally
    // row and sends no cartonCount, so we fall back to summing the rows.
    const cartonFromCompletion = Number(completionData.cartonCount)
    const cartonCount = Number.isFinite(cartonFromCompletion) && cartonFromCompletion > 0
      ? cartonFromCompletion
      : tallies.reduce((s, t) => s + ((t.get('cartons') as number) || 0), 0)
    const job = await ProductionJob.findById(task.jobId)
    const packSizeGrams = (job?.get('packSizeGrams') as number) || 0
    // Box & Carton is now the TERMINAL production step (WS-2 #10): mark the job `completed` so it
    // becomes challan-eligible (routes/challans.ts `/eligible` filters on status:'completed').
    // Dispatch + PO finalization + flow-through consumption happen at the Challan dispatch action.
    // #15: quantity-aware completion. The job still completes on the terminal task (sometimes you
    // genuinely ship short), but a shortfall is recorded + flagged rather than silently swallowed — and
    // packedUnits===0 (no carton tally) is the loudest case (it also produces no FG lot below).
    const targetUnits = Number(job?.get('targetUnits')) || 0
    const shortfallUnits = targetUnits > 0 ? Math.max(0, targetUnits - packedUnits) : 0
    await ProductionJob.findByIdAndUpdate(task.jobId, {
      packedUnits,
      cartonCount,
      status: 'completed',
      shortfallUnits,
      ...(packSizeGrams ? { packedTotalKg: (packedUnits * packSizeGrams) / 1000 } : {}),
    })
    // Record the fill method the packer chose (machine/manual) for rate observation (the machine
    // benchmark is faster) — the machine capability was already re-checked in the /complete route.
    const fm = completionData.fillMethod
    if (fm === 'machine' || fm === 'manual') {
      try { await Task.findByIdAndUpdate(task._id, { fillMethod: fm }) } catch (err) { console.error('[fillMethod record]', err) }
    }
    // #11: the entered cartons must be able to HOLD all the packets per the carton config. The card
    // warns live; if submitted under-cartoned anyway, raise the supervisor flag. Skipped when the pack
    // size has no carton config (the card shows a soft "no config" note instead).
    if (cartonCount > 0 && packedUnits > 0) {
      try {
        const perCarton = await packsPerCarton(task.orgId, packSizeGrams)
        if (perCarton && perCarton > 0) {
          const needed = Math.ceil(packedUnits / perCarton)
          if (cartonCount < needed) {
            await emitFlag({
              orgId: task.orgId, type: 'carton_reconcile_mismatch', severity: 'warning',
              audience: ['supervisor', 'ops_manager', 'plant_manager'], source: 'packing',
              message: `${job?.get('shortId') ?? 'Job'} — ${cartonCount} carton(s) can't hold ${packedUnits} packet(s) at ${perCarton}/carton (needs ${needed}). Verify the carton count.`,
              payload: { jobId: String(task.jobId), packedUnits, cartonCount, perCarton, needed },
              createdBy: userId,
            })
          }
        }
      } catch (err) { console.error('[carton accommodation] non-fatal:', err) }
    }
    // Only warn about the shortfall the makeup hasn't already picked up — earlier short stages may
    // have spawned children mid-flow, so the terminal gap is often already in production.
    const uncoveredShortfall = shortfallUnits - (Number(job?.get('makeupSpawnedUnits')) || 0)
    if (uncoveredShortfall > 0) {
      try {
        await emitFlag({
          orgId: task.orgId, type: 'production_shortfall', severity: packedUnits === 0 ? 'critical' : 'warning',
          audience: ['plant_manager', 'ops_manager'], source: 'packing',
          message: packedUnits === 0
            ? `${job?.get('shortId') ?? 'Job'} cartoned with NO units recorded — target ${targetUnits}. No finished goods were produced.`
            : `${job?.get('shortId') ?? 'Job'} produced ${packedUnits}/${targetUnits} — ${shortfallUnits} short. Produce the remainder or close the order short.`,
          payload: { jobId: String(task.jobId), poNumber: job?.get('poNumber') ?? null, targetUnits, packedUnits, shortfallUnits },
          createdBy: userId,
        })
      } catch (err) { console.error('[production_shortfall flag] non-fatal:', err) }
    }
    // Finished-goods receipt: book the produced units into FG inventory (idempotent per job).
    if (job) {
      try {
        await recordProduction({
          _id: job._id, orgId: task.orgId, packedUnits,
          batchCode: job.get('batchCode'), clientSku: job.get('clientSku'), product: job.get('product'),
          grainVariety: job.get('grainVariety'), packSizeGrams, packForm: job.get('packForm'),
          expiryDate: job.get('expiryDate'), mrp: job.get('mrp'), unitSellPrice: job.get('unitSellPrice'),
          productionMode: job.get('productionMode'),
        }, userId)
      } catch (err) { console.error('[recordProduction] non-fatal:', err) }
    }

    // W4: fill/seal/carton merged into this terminal card. For NEW merged-graph jobs (no separate
    // packer_fill_pouches task) the flour-consumption trigger lives HERE, keyed off the sealed count
    // (this card's tally `count`). In-flight jobs created before W4 still carry a fill task whose
    // handler owns consumption — skip when a fill task exists, so we never double-draw.
    const hasFillTask = await Task.exists({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_fill_pouches' })
    if (!hasFillTask) {
      // Coded-but-unsealed leftover flag (partial fulfillment): coding materials left on articles that
      // were never sealed → reuse/discard for the inventory manager. Mirrors the old fill-completion flag,
      // now comparing coded vs the terminal sealed/packed count.
      const codeTallies = await PackTally.find({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_code_all_pouches' })
      const coded = codeTallies.reduce((s, t) => s + (t.get('count') as number), 0)
      const delta = leftoverDelta(coded, packedUnits)
      if (delta > 0) {
        const sku = job?.get('clientSku') as string | undefined
        const codingCats = categoriesForTask('packer_code_all_pouches')
        const codingMats = await PackingMaterial.find({ orgId: task.orgId, category: { $in: codingCats as any } })
          .select('_id').lean()
        const codingIds = new Set(codingMats.map(m => String(m._id)))
        const bom = sku ? await MaterialBom.findOne({ orgId: task.orgId, productSku: sku }).lean() : null
        const materials = (bom?.lines ?? [])
          .filter((l: any) => codingIds.has(String(l.materialId)) && l.isDefault !== false)
          .map((l: any) => ({ materialId: String(l.materialId), qtyPerUnit: Number(l.qty) }))
        await emitFlag({
          orgId: task.orgId, type: 'packing_leftover', severity: 'warning',
          audience: ['inventory_manager'], source: 'packing',
          message: `${delta} coded ${sku ?? 'article'}(s) left over — reuse or discard`,
          payload: { jobId: String(task.jobId), batchCode: job?.get('batchCode') ?? null, coded, filled: packedUnits, delta, materials },
          createdBy: userId,
        })
      }
      // Repack flow-through: draw runKg from the lots declared at qm_incoming_goods_check. No-op for
      // in_house (mode guard). Non-fatal — a consumption fault can't block packing.
      try {
        const j = await ProductionJob.findById(task.jobId).select('targetUnits packSizeGrams productionMode').lean()
        if (j && (j.productionMode === 'repack' || j.productionMode === 'outsourced')) {
          const runKg = ((Number(j.targetUnits) || 0) * (Number(j.packSizeGrams) || 0)) / 1000
          await consumeDeclaredForRun(task.orgId, String(task.jobId), runKg, userId)
        }
      } catch (err) { console.error('[consumeDeclaredForRun:pack] non-fatal:', err) }
      // Lot-level FEFO traceability draw: which intermediate-flour SubLots this pack consumed. In-house
      // only (repack/outsourced draw raw material, not the flour pool). Non-fatal + idempotent
      // (drawIntermediateFefo guards on consumingJobId+reason).
      try {
        const j = await ProductionJob.findById(task.jobId).select('grainVariety packSizeGrams productionMode').lean() as
          { grainVariety?: string; packSizeGrams?: number; productionMode?: string } | null
        if (j?.grainVariety && j.packSizeGrams && j.productionMode !== 'repack' && j.productionMode !== 'outsourced') {
          const sealedKg = (packedUnits * Number(j.packSizeGrams)) / 1000
          const { drawn } = await drawIntermediateFefo(task.orgId, j.grainVariety, sealedKg, String(task.jobId), 'fill_consumption', userId, String(task._id))
          // Confirm-before-switch bought-in fallback (merged-graph Pack card draw): milled short AND a
          // Pack-card tally confirmed bought-in → draw the remainder from same-variety bought-in stock.
          const shortfall = sealedKg - drawn
          if (shortfall > 0.0001 && await PackTally.exists({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_box_and_carton', usedBoughtIn: true })) {
            await drawBoughtInFlourFallback(task.orgId, j.grainVariety, shortfall, String(task.jobId), userId)
          }
        }
      } catch (err) { console.error('[intermediate draw:pack] non-fatal:', err) }
    }
  }

  // Milling-only (to-stock) jobs terminate at sieving — they have no box_and_carton, so nothing else
  // would ever flip them to 'completed'. Complete when the job's last task finishes; otherwise they'd
  // sit 'pending' forever (permanently blocking the provisioning dedupe + tripping dispatch alarms).
  // NOTE: ProductionJob has no `completedAt` field (packer_box_and_carton doesn't set one either —
  // `updatedAt` via schema timestamps already covers it), so only `status` is updated here.
  {
    const mj = await ProductionJob.findById(task.jobId).select('millingOnly status').lean()
    if (mj?.millingOnly && mj.status !== 'completed') {
      const remaining = await Task.countDocuments({ orgId: task.orgId, jobId: task.jobId, status: { $ne: 'done' } })
      if (remaining === 0) await ProductionJob.findByIdAndUpdate(task.jobId, { status: 'completed' })
    }
  }

  // Fill completion: coded-but-unfilled articles (partial fulfillment) → leftover flag for the
  // inventory manager to resolve (reuse credits stock / discard records disposal). Carries the
  // seq-22 (coding) materials so the reuse credit is computed without re-deriving on resolve.
  if (task.taskType === 'packer_fill_pouches') {
    const tallies = await PackTally.find({
      orgId: task.orgId, jobId: task.jobId,
      taskType: { $in: ['packer_code_all_pouches', 'packer_fill_pouches'] },
    })
    const sumFor = (tt: string) => tallies
      .filter(t => (t.get('taskType') as string) === tt)
      .reduce((s, t) => s + (t.get('count') as number), 0)
    const coded = sumFor('packer_code_all_pouches')
    const filled = sumFor('packer_fill_pouches')
    const delta = leftoverDelta(coded, filled)
    if (delta > 0) {
      const job = await ProductionJob.findById(task.jobId).select('clientSku batchCode')
      const sku = job?.get('clientSku') as string | undefined
      const codingCats = categoriesForTask('packer_code_all_pouches')
      const codingMats = await PackingMaterial.find({ orgId: task.orgId, category: { $in: codingCats as any } })
        .select('_id').lean()
      const codingIds = new Set(codingMats.map(m => String(m._id)))
      const bom = sku ? await MaterialBom.findOne({ orgId: task.orgId, productSku: sku }).lean() : null
      // Reuse-credit is derived from the BOM's DEFAULT coding lines (same set the coding-step
      // deduction consumed). KNOWN LIMITATION: if a packer SUBSTITUTED a material at coding, the
      // ledger debited the substitute but this credits the default — a rare M0 ledger drift.
      const materials = (bom?.lines ?? [])
        .filter((l: any) => codingIds.has(String(l.materialId)) && l.isDefault !== false)
        .map((l: any) => ({ materialId: String(l.materialId), qtyPerUnit: Number(l.qty) }))
      await emitFlag({
        orgId: task.orgId, type: 'packing_leftover', severity: 'warning',
        audience: ['inventory_manager'], source: 'packing',
        message: `${delta} coded ${sku ?? 'article'}(s) left over — reuse or discard`,
        payload: { jobId: String(task.jobId), batchCode: job?.get('batchCode') ?? null, coded, filled, delta, materials },
        createdBy: userId,
      })
    }
    // Repack flow-through: draw runKg from the lots declared at qm_incoming_goods_check.
    // No-op for in_house (mode guard). Non-fatal — a consumption fault can't block packing.
    try {
      const j = await ProductionJob.findById(task.jobId).select('targetUnits packSizeGrams productionMode').lean()
      if (j && (j.productionMode === 'repack' || j.productionMode === 'outsourced')) {
        const runKg = ((Number(j.targetUnits) || 0) * (Number(j.packSizeGrams) || 0)) / 1000
        await consumeDeclaredForRun(task.orgId, String(task.jobId), runKg, userId)
      }
    } catch (err) { console.error('[consumeDeclaredForRun:fill] non-fatal:', err) }
    // Lot-level FEFO traceability draw: record which intermediate-flour SubLots this fill consumed.
    // In-house only (repack/outsourced fills draw raw material, not the flour pool). Non-fatal +
    // idempotent (drawIntermediateFefo guards on consumingJobId+reason).
    try {
      const j = await ProductionJob.findById(task.jobId).select('grainVariety packSizeGrams productionMode').lean() as
        { grainVariety?: string; packSizeGrams?: number; productionMode?: string } | null
      if (j?.grainVariety && j.packSizeGrams && j.productionMode !== 'repack' && j.productionMode !== 'outsourced') {
        const tallies = await PackTally.find({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_fill_pouches' }).select('count usedBoughtIn').lean()
        const units = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
        const filledKg = (units * Number(j.packSizeGrams)) / 1000
        const { drawn } = await drawIntermediateFefo(task.orgId, j.grainVariety, filledKg, String(task.jobId), 'fill_consumption', userId, String(task._id))
        // Confirm-before-switch bought-in fallback: milled couldn't cover the fill AND a tally was
        // explicitly confirmed to draw bought-in flour → draw the remainder from same-variety bought-in
        // stock. Gated on the operator confirmation persisted at the tally (usedBoughtIn); idempotent.
        const shortfall = filledKg - drawn
        if (shortfall > 0.0001 && tallies.some(t => t.usedBoughtIn === true)) {
          await drawBoughtInFlourFallback(task.orgId, j.grainVariety, shortfall, String(task.jobId), userId)
        }
      }
    } catch (err) { console.error('[intermediate draw] non-fatal:', err) }
  }

  // (WS-2 #10) The dispatch task is removed: dispatch is now the Challan action. Job dispatch
  // status, PO finalization, and outsourced flow-through consumption are all owned by challan
  // finalization (see completeDispatchTask, called from routes/challans.ts).

  // QM releases the manually-assigned batch code; record it on the job so the packer
  // batch-coding track can reference it.
  if (task.taskType === 'qm_release_batch_code' && typeof completionData.batchCode === 'string') {
    // QM enters the label fields printed alongside the batch code: packing date, shelf life (days),
    // MRP. Expiry is DERIVED here (packing date + shelf-life days, in UTC) — never trusted from the client.
    const update: Record<string, unknown> = {
      batchCode: (completionData.batchCode as string).trim(),
      batchCodeReleasedBy: userId,
      batchCodeReleasedAt: now,
      batchCodeApproved: true,
    }
    const packing = new Date(completionData.packingDate as string)
    const shelfLifeDays = Number(completionData.shelfLifeDays)
    if (completionData.packingDate && !isNaN(packing.getTime())) {
      update.packingDate = packing
      if (Number.isInteger(shelfLifeDays) && shelfLifeDays > 0) {
        update.shelfLifeDays = shelfLifeDays
        const exp = new Date(packing)
        exp.setUTCDate(exp.getUTCDate() + shelfLifeDays)
        update.expiryDate = exp
      }
    }
    const mrp = Number(completionData.mrp)
    if (Number.isFinite(mrp) && mrp >= 0) update.mrp = mrp
    await ProductionJob.findByIdAndUpdate(task.jobId, update)
  }

  // Quality gate: a failing gating task quarantines the job and halts the chain.
  if (GATING_TASK_TYPES.has(task.taskType) && completionData.result === 'fail') {
    const held = await ProductionJob.findByIdAndUpdate(task.jobId, {
      status: 'qc_hold',
      holdReason: `${task.taskType} failed`,
      heldByTask: task._id,
      heldAt: now,
    }, { new: true })
    // Standing alarm so a quarantined job can't silently fall off the floor: it leaves every task
    // queue (its next step stays `locked`), so without this it's invisible outside the Held Jobs
    // page. Lands on the managers' Live Alarms board; cleared when the job is released or closed.
    // packer_box_and_carton now carries the folded QC gate — read it as "QC / metal detection" in the
    // alarm rather than the raw "packer box and carton", so the reason reads as a quality hold.
    const gateLabel = task.taskType === 'packer_box_and_carton'
      ? 'QC / metal detection'
      : task.taskType.replace(/^qm_/, '').replace(/_/g, ' ')
    try {
      await emitFlag({
        orgId: task.orgId, type: 'qc_hold', severity: 'critical', source: 'quality_gate',
        audience: ['quality_manager', 'supervisor', 'ops_manager', 'plant_manager'],
        message: `${held?.get('shortId') ?? 'A job'} quarantined — ${gateLabel} failed`,
        payload: { jobId: String(task.jobId), shortId: held?.get('shortId') ?? null, taskType: task.taskType },
        createdBy: userId,
      })
    } catch (err) { console.error('[qc_hold flag] non-fatal:', err) }
    // IG QC pooling: a failed moisture reading condemns the whole SHARED pool, so quarantine the pooled
    // sibling jobs too (they draw from the same flour) — else they'd sit `locked` with no alarm while
    // their pool is held. Pool membership = sibling sieve-runs tagged with this job as their merge lead.
    if (task.taskType === 'qm_flour_moisture_test') {
      try {
        const siblingSieves = await Task.find({
          orgId: task.orgId, taskType: 'siever_sieve_run', 'completionData.leadJobId': String(task.jobId),
        }).select('jobId')
        for (const s of siblingSieves) {
          const sibHeld = await ProductionJob.findOneAndUpdate(
            { _id: s.get('jobId'), orgId: task.orgId, status: { $ne: 'qc_hold' } },
            { status: 'qc_hold', holdReason: `${task.taskType} failed (pooled)`, heldByTask: task._id, heldAt: now },
            { new: true },
          )
          if (!sibHeld) continue
          try {
            await emitFlag({
              orgId: task.orgId, type: 'qc_hold', severity: 'critical', source: 'quality_gate',
              audience: ['quality_manager', 'supervisor', 'ops_manager', 'plant_manager'],
              message: `${sibHeld.get('shortId') ?? 'A job'} quarantined — ${gateLabel} failed (pooled)`,
              payload: { jobId: String(s.get('jobId')), shortId: sibHeld.get('shortId') ?? null, taskType: task.taskType },
              createdBy: userId,
            })
          } catch (err) { console.error('[qc_hold pool flag] non-fatal:', err) }
        }
      } catch (err) { console.error('[IG QC pool quarantine] non-fatal:', err) }
    }
    return []
  }

  // W2: intermediate flour is drawable by fill only once its run CLEARED the moisture gate. We're past
  // the fail-return above, so this qm_flour_moisture_test completion did not fail — flag this run's
  // sub-lots QC-passed so drawIntermediateFefo + the fill availability gate stop treating them as
  // not-yet-QC'd. Scoped by (orgId, jobId) — the sub-lots that same run produced.
  if (task.taskType === 'qm_flour_moisture_test') {
    try { await SubLot.updateMany({ orgId: task.orgId, jobId: task.jobId }, { $set: { qcPassed: true } }) }
    catch (err) { console.error('[qcPassed flag] non-fatal:', err) }
    // IG QC pooling: this lead reading covers the SHARED pool (all sub-lots live under it, now flagged
    // QC-passed above). Resolve the pooled siblings' held moisture test — pass → done (merged). Sibling
    // jobs then pack from the lead's QC-passed pool (drawIntermediateFefo draws across the variety).
    try {
      const siblingSieves = await Task.find({
        orgId: task.orgId, taskType: 'siever_sieve_run', 'completionData.leadJobId': String(task.jobId),
      }).select('jobId')
      for (const s of siblingSieves) {
        await Task.findOneAndUpdate(
          { orgId: task.orgId, jobId: s.get('jobId'), taskType: 'qm_flour_moisture_test', status: { $ne: 'done' } } as any,
          { $set: { status: 'done', completedAt: now, durationMinutes: 0, assignedTo: userId,
                    completionData: { merged: true, leadJobId: String(task.jobId) } } },
        )
      }
    } catch (err) { console.error('[IG QC pool resolve] non-fatal:', err) }
  }

  // Eager makeup: if this stage recorded a partial quantity, spawn a backorder child for the balance
  // NOW rather than waiting for dispatch. Non-fatal + non-blocking. Skipped for consolidated (merged)
  // milling/sieving runs — their per-job output isn't individually recorded; each pooled job's own
  // packing stage (never consolidated) catches the shortfall instead.
  try { await maybeSpawnStageMakeup(task, completionData, userId, opts) }
  catch (err) { console.error('[stage makeup] non-fatal:', err) }

  // Unlock tasks whose all dependencies are now done
  const allJobTasks = await Task.find({ jobId: task.jobId })
  const doneTasks = new Set(allJobTasks.filter(t => t.status === 'done').map(t => t._id.toString()))
  doneTasks.add(task._id.toString())
  // Task types that have already started (in_progress or done) — for start-gate checks.
  const startedTypes = new Set(
    allJobTasks.filter(t => t.status === 'in_progress' || t.status === 'done').map(t => t.taskType),
  )

  const unlockedRoles: string[] = []
  for (const jobTask of allJobTasks) {
    if (jobTask.status !== 'locked') continue
    const allDepsDone = jobTask.dependsOn.every(depId => doneTasks.has(depId.toString()))
    const startGate = jobTask.get('startsAfter') as string | undefined
    const startGateOpen = !startGate || startedTypes.has(startGate)
    if (allDepsDone && startGateOpen) {
      await Task.findByIdAndUpdate(jobTask._id, { status: 'ready', readyAt: new Date() })
      unlockedRoles.push(String(jobTask.get('roleRequired')))
    }
  }
  return unlockedRoles
}

// Milling extraction fallback when a variety has no ProductConfig — mirrors MillingHostForm's default.
const MILLING_YIELD_DEFAULT = 0.92

// Per-stage makeup trigger. Works out how many units survived THIS stage and hands them to the
// cumulative makeup core (services/makeup — lazy-imported to dodge the makeup↔taskEngine require
// cycle). Only the quantity-bearing stages participate; setup/QC/cleaning carry no quantity. The
// caller skips this for consolidated (merged) runs.
async function maybeSpawnStageMakeup(
  task: TaskDoc, completionData: Record<string, unknown>, userId: string,
  opts: { merged?: boolean },
): Promise<void> {
  if (opts.merged) return
  const type = task.taskType
  // packer_apply_labels is a trigger (re-enabled per Tahsin 2026-07-31): labelling and coding are the
  // two parallel pouch-prep tracks and either falling short caps the fill, so a short label stage
  // eagerly spawns a packing-side makeup. Cumulative accounting in spawnStageMakeup dedupes against the
  // tighter of coding/labelling and the later carton net so they never double-spawn. Caveat this
  // reintroduces: front labels are generic and often under-logged, so a partial label tally can
  // fabricate a phantom makeup (SH-98: a 446-unit child off a 100-of-546 log that still shipped 546).
  // The filled ≤ min(coded,labelled) fill cap stays in place as the backstop. Under review.
  if (!['miller_milling', 'siever_sieve_run', 'blender_blend_mix', 'packer_code_all_pouches', 'packer_apply_labels', 'packer_box_and_carton'].includes(type)) return

  const job = await ProductionJob.findById(task.jobId)
  if (!job) return
  const targetUnits = Number(job.get('targetUnits')) || 0
  if (targetUnits <= 0) return           // kg-only intermediate / milling-to-stock jobs opt out
  const qtyFlourKg = Number(job.get('qty')) || 0

  // survivedUnits = units that made it through this stage. startAtPacking says whether the makeup can
  // draw already-milled flour (packing-side loss) or must remake flour (milling/sieving fell short).
  let survivedUnits: number
  let startAtPacking: boolean
  if (type === 'miller_milling') {
    if (qtyFlourKg <= 0) return
    const variety = job.get('grainVariety') as string | undefined
    const cfg = variety ? await ProductConfig.findOne({ orgId: task.orgId, productKey: variety }).select('yieldPct').lean() : null
    const yieldPct = Number((cfg as any)?.yieldPct) || MILLING_YIELD_DEFAULT
    // Milling is measured on the GRAIN side. Yield is a grain-side markup: to hit `qty` kg of flour the
    // miller loads `qty × (2 − yield)` kg of grain (the exact figure MillingHostForm shows). Loading
    // that much grain = full target → no shortfall. (Converting grain→flour via ×yield instead would
    // mis-invert the markup — (2 − y) × y ≠ 1 — fabricating a ~0.6% phantom shortfall on jobs that
    // actually milled in full.) `milledTotalKg` is the grain loaded.
    const grainNeededKg = qtyFlourKg * (2 - yieldPct)
    const milledGrainKg = Number(job.get('milledTotalKg')) || 0
    survivedUnits = grainNeededKg > 0 ? Math.round(targetUnits * Math.min(1, milledGrainKg / grainNeededKg)) : targetUnits
    startAtPacking = false
  } else if (type === 'siever_sieve_run') {
    if (qtyFlourKg <= 0) return
    const sievedKg = Number(completionData.sievedKg ?? completionData.flourKg) || 0
    survivedUnits = Math.round(targetUnits * Math.min(1, sievedKg / qtyFlourKg))
    startAtPacking = false
  } else if (type === 'blender_blend_mix') {
    // A blend's mix step IS its flour-production stage (it replaces milling+sieving). Output = this
    // job's sub-lots × kgPerDrum — the same measure consumeBlend uses. A short blend has no shared
    // intermediate pool to top up from (unlike in-house flour), so the makeup must RE-MIX the missing
    // flour: full graph, not a packing-start.
    if (qtyFlourKg <= 0) return
    const subs = await SubLot.find({ orgId: task.orgId, jobId: task.jobId }).select('drumCount kg').lean()
    // No sub-lots means the mix wasn't kg-tracked on this job — defer to the terminal (box_and_carton)
    // catch rather than treat "no data" as "zero produced" and over-spawn.
    if (subs.length === 0) return
    const cfg = await ProductConfig.findOne({ orgId: task.orgId, productKey: job.get('grainVariety') }).select('kgPerDrum').lean()
    const kgPerDrum = Number((cfg as any)?.kgPerDrum) || 0
    const outputKg = subs.reduce((s, sl) => s + subLotKg((sl as any).kg, (sl as any).drumCount, kgPerDrum), 0)
    survivedUnits = Math.round(targetUnits * Math.min(1, outputKg / qtyFlourKg))
    startAtPacking = false
  } else if (type === 'packer_code_all_pouches' || type === 'packer_apply_labels') {
    // Coding and labelling are the two parallel pouch-prep tracks; either one falling short caps the
    // units that can be filled, so both trigger an eager packing-side makeup (cumulative accounting in
    // spawnStageMakeup dedupes so the tighter of the two — and the later carton net — never double-spawn).
    const tallies = await PackTally.find({ orgId: task.orgId, jobId: task.jobId, taskType: type }).select('count').lean()
    // No tallies means this stage wasn't unit-tracked on this job — defer to the terminal
    // (box_and_carton) catch rather than treat "no data" as "zero produced" and over-spawn.
    if (tallies.length === 0) return
    survivedUnits = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
    startAtPacking = true
  } else { // packer_box_and_carton — terminal safety net
    survivedUnits = Number(job.get('packedUnits')) || 0
    startAtPacking = true
  }

  const { spawnStageMakeup } = await import('./makeup')
  await spawnStageMakeup(task.orgId, String(task.jobId), survivedUnits, startAtPacking, userId)
}

// Complete one step of a consolidated per-variety run: finish the lead task normally,
// then fan out — force every sibling job's same-typed task that is currently actionable
// (ready|in_progress) to done and unlock its successors. A sibling whose matching task is
// still `locked` (its own predecessors aren't done yet) is skipped, not completed. The run
// total stays on the lead job (no apportionment).
//
// `snapshotJobIds` scopes the fan-out to the exact same-variety jobs the operator saw on the
// card (the frontend's VarietyRun.tasks). This stops a same-variety PO that became actionable
// AFTER the card was built — never reviewed by the operator — from being silently swept into
// this completion; it is left for its own future run. The same-variety + status guards remain
// as defense-in-depth. When omitted (legacy clients), the broad same-variety sweep is kept.
//
// Fan-out is best-effort / non-atomic but idempotent: each sibling transition is
// status-guarded, so re-invoking after a partial failure safely resumes — already-`done`
// siblings are skipped and only the remaining actionable ones advance.
export async function completeMergedRun(
  leadTaskId: string, completionData: Record<string, unknown>, userId: string, userName: string,
  snapshotJobIds?: string[],
) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  if (lead.assignedTo !== userId) throw new Error('Not assigned to you')
  if (lead.status !== 'in_progress') throw new Error('Lead task is not in progress')
  if (!CONSOLIDATABLE_TASK_TYPES.has(lead.taskType)) throw new Error('Task type is not consolidatable')

  const leadJob = await ProductionJob.findById(lead.jobId)
  const variety = leadJob?.get('grainVariety') as string | undefined
  if (!variety) throw new Error('Lead job has no variety')

  // Milling milled the whole pool under the LEAD's mill-runs, so its milledTotalKg rollup + raw
  // consumption are apportioned across the pooled jobs AFTER the fan-out (below) — suppress the
  // lead's per-job rollup here so it doesn't record/consume the entire pool. Sieving and the other
  // consolidated steps have no per-job rollup, so they complete normally.
  const isMilling = lead.taskType === 'miller_milling'

  // Complete the lead (runs MillRun guard + unlock; milling rollup suppressed when isMilling).
  await completeTask(leadTaskId, completionData, userId, userName, { skipMillRollup: isMilling, merged: true })

  // Siblings: same taskType + same variety, still actionable, excluding the lead's job —
  // and, when the operator's card snapshot is supplied, restricted to those displayed jobs.
  const jobFilter: Record<string, unknown> = {
    orgId: lead.orgId, grainVariety: variety, _id: { $ne: lead.jobId },
  }
  if (snapshotJobIds) {
    jobFilter._id = { $ne: lead.jobId, $in: snapshotJobIds }
  }
  const siblingJobs = await ProductionJob.find(jobFilter).select('_id')
  const now = new Date()
  const pooledJobIds: any[] = [lead.jobId]
  // Best-effort / non-atomic but idempotent: the status-guarded findOneAndUpdate below means
  // a re-invocation after a partial failure safely resumes — siblings already `done` (or still
  // `locked` because their predecessors aren't done) are skipped, only actionable ones advance.
  for (const sj of siblingJobs) {
    const t = await Task.findOne({
      orgId: lead.orgId, jobId: sj._id, taskType: lead.taskType,
      status: { $in: ['ready', 'in_progress'] },
    })
    if (!t) continue
    const done = await Task.findOneAndUpdate(
      { _id: t._id, status: { $in: ['ready', 'in_progress'] } } as any,
      { $set: { status: 'done', completedAt: now, durationMinutes: 0,
                completionData: { merged: true, leadJobId: String(lead.jobId) }, assignedTo: userId, assignedToName: userName } },
    )
    if (done) {
      await applyCompletionEffects(t, { merged: true }, userId, now, { skipMillRollup: isMilling, merged: true })
      pooledJobIds.push(sj._id)
    }
  }

  // Milling apportionment: split the actual milled total (logged under the lead's mill-runs) across
  // the pooled jobs PRO-RATA by ordered qty, so each job records its OWN milledTotalKg and consumes
  // its OWN declared grain lot its share — instead of the lead consuming the entire pool.
  if (isMilling) {
    const jobs = await ProductionJob.find({ orgId: lead.orgId, _id: { $in: pooledJobIds } }).select('qty')
    const runs = await MillRun.find({ orgId: lead.orgId, jobId: { $in: pooledJobIds } })
    const totalMilled = runs.reduce(
      (sum, r) => sum + (r.get('hopperLoads') as Array<{ kg: number }>).reduce((a, l) => a + l.kg, 0), 0)
    const totalQty = jobs.reduce((s, j) => s + (Number(j.get('qty')) || 0), 0)
    let assigned = 0
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i]
      const qty = Number(j.get('qty')) || 0
      // Last job absorbs the rounding remainder so the shares sum exactly to the milled total.
      const share = i === jobs.length - 1
        ? totalMilled - assigned
        : (totalQty > 0 ? Math.round(totalMilled * qty / totalQty) : 0)
      assigned += share
      await ProductionJob.findByIdAndUpdate(j._id, { milledTotalKg: share })
      try { await consumeInHouseMilling(lead.orgId, String(j._id), userId) }
      catch (err) { console.error('[consumeInHouseMilling:merged] non-fatal:', err) }
    }
  }

  // Pooled single-reading QM checks. A consolidated run mills/sieves the WHOLE pool under the lead, so
  // the trial PSD (off milling) and the IG QC moisture test (off sieving) are single readings on the
  // SHARED pooled flour — the QM does ONE on the lead, never a redundant per-sibling card.
  const siblingIds = pooledJobIds.filter(jid => String(jid) !== String(lead.jobId))
  if (siblingIds.length) {
    if (isMilling) {
      // Trial PSD is advisory (never gates). A sibling's stayed `locked` for the whole milling run
      // (startMergedRun skips siblings' start-gate) and would only surface as a redundant card at
      // completion — auto-complete it here instead, inheriting the lead's reading when the QM did it.
      const leadPsd = await Task.findOne({ orgId: lead.orgId, jobId: lead.jobId, taskType: 'qm_trial_psd_check' })
      const inherited = leadPsd?.get('status') === 'done' ? (leadPsd.get('completionData') as Record<string, unknown>) : null
      for (const jid of siblingIds) {
        await Task.findOneAndUpdate(
          { orgId: lead.orgId, jobId: jid, taskType: 'qm_trial_psd_check', status: { $ne: 'done' } } as any,
          { $set: { status: 'done', completedAt: now, durationMinutes: 0, assignedTo: userId, assignedToName: userName,
                    completionData: { ...(inherited ?? {}), merged: true, leadJobId: String(lead.jobId) } } },
        )
      }
    } else if (lead.taskType === 'siever_sieve_run') {
      // IG QC is a HACCP CCP. Keep the pooled siblings' moisture test OUT of the QM queue — they hold no
      // sub-lots (all live under the lead), so their reading would flag nothing. The sibling fan-out above
      // unlocked it to `ready`; re-lock it. The lead's real reading resolves the pool (pass → siblings
      // done / fail → siblings quarantined) in applyCompletionEffects when the QM completes it.
      for (const jid of siblingIds) {
        await Task.findOneAndUpdate(
          { orgId: lead.orgId, jobId: jid, taskType: 'qm_flour_moisture_test', status: { $nin: ['done', 'in_progress'] } } as any,
          { $set: { status: 'locked' }, $unset: { readyAt: '' } },
        )
      }
    }
  }
}

// Claim a whole consolidated run for one worker so peers (and other shifts) stop seeing it —
// the run-card analogue of startTask. Starting the lead alone left every sibling `ready`, so a
// second miller/siever's queue rebuilt the same variety run from those siblings. Here we start the
// lead normally (atomic ready→in_progress + its own start-gate unlock) and then claim each
// near-horizon sibling (same taskType + variety, snapshot-scoped) as in_progress for this worker.
// Siblings are claimed WITHOUT running their start-gate unlock: as today, their downstream unlocks
// at merged completion (applyCompletionEffects), so this changes visibility only, not the workflow.
export async function startMergedRun(
  leadTaskId: string, userId: string, userName: string, orgId: string,
  snapshotJobIds?: string[],
) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  if (!CONSOLIDATABLE_TASK_TYPES.has(lead.taskType)) throw new Error('Task type is not consolidatable')
  const leadJob = await ProductionJob.findById(lead.jobId)
  const variety = leadJob?.get('grainVariety') as string | undefined
  if (!variety) throw new Error('Lead job has no variety')

  // Lead: same atomic claim + start-gate unlock a solo start would do (throws if already claimed).
  await startTask(leadTaskId, userId, userName, orgId)

  // Siblings: same taskType + variety, still `ready`, excluding the lead's job — and, when supplied,
  // restricted to the operator's card snapshot (the near-horizon set). Each claim is status-guarded
  // so a sibling another worker grabbed first is simply skipped, never stolen.
  const jobFilter: Record<string, unknown> = { orgId, grainVariety: variety, _id: { $ne: lead.jobId } }
  if (snapshotJobIds) jobFilter._id = { $ne: lead.jobId, $in: snapshotJobIds }
  const siblingJobs = await ProductionJob.find(jobFilter).select('_id')
  const now = new Date()
  for (const sj of siblingJobs) {
    await Task.findOneAndUpdate(
      { orgId, jobId: sj._id, taskType: lead.taskType, status: 'ready', assignedTo: { $exists: false } } as any,
      { $set: { status: 'in_progress', assignedTo: userId, assignedToName: userName, startedAt: now } },
    )
  }
}

// Release a whole consolidated run back to the pool (run-card analogue of the single-task release).
// Owner-scoped + status-guarded: returns the lead and every sibling THIS worker claimed for the
// variety+taskType to `ready` (bumping readyAt so they re-surface as fresh to peers / the next
// shift). Partial work (mill runs, sub-lots) is keyed by job/taskType, not the owner, so it survives.
export async function releaseMergedRun(leadTaskId: string, userId: string, orgId: string) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  if (lead.assignedTo !== userId) throw new Error('Not assigned to you')
  if (lead.status !== 'in_progress') throw new Error('Lead task is not in progress')
  const leadJob = await ProductionJob.findById(lead.jobId)
  const variety = leadJob?.get('grainVariety') as string | undefined
  if (!variety) throw new Error('Lead job has no variety')

  const now = new Date()
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id')
  for (const j of jobs) {
    await Task.findOneAndUpdate(
      { orgId, jobId: j._id, taskType: lead.taskType, status: 'in_progress', assignedTo: userId } as any,
      { $set: { status: 'ready', readyAt: now, releasedAt: now }, $unset: { assignedTo: '', assignedToName: '', startedAt: '' } },
    )
  }
}

// Manager force-release of a WHOLE consolidated run (any owner) — same as releaseMergedRun but not
// scoped to the caller. Releases every in-progress task of the lead's type + variety back to the pool.
export async function forceReleaseMergedRun(leadTaskId: string, orgId: string) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  const leadJob = await ProductionJob.findById(lead.jobId)
  const variety = leadJob?.get('grainVariety') as string | undefined
  if (!variety) throw new Error('Lead job has no variety')
  const now = new Date()
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id')
  let released = 0
  for (const j of jobs) {
    const r = await Task.findOneAndUpdate(
      { orgId, jobId: j._id, taskType: lead.taskType, status: 'in_progress' } as any,
      { $set: { status: 'ready', readyAt: now, releasedAt: now }, $unset: { assignedTo: '', assignedToName: '', startedAt: '' } },
    )
    if (r) released++
  }
  return released
}

// Per-task reopen body shared by reopenTask and the merged-run fan-out: re-checks that no
// dependent has started, atomically transitions the (still-`done`) task back to `in_progress`,
// re-locks the `ready` dependents this completion had unlocked, and writes the reopen audit.
// Returns true if the task was reopened, false if it was not actionable (already not `done`,
// or a dependent has since started) so callers can skip it. Caller owns the role/owner guards.
async function reopenOneTask(task: TaskDoc, uid: string): Promise<boolean> {
  const dependents = await Task.find({ jobId: task.jobId, dependsOn: task._id })
  if (dependents.some(d => d.status === 'in_progress' || d.status === 'done')) {
    return false
  }

  const now = new Date()
  const reopened = await Task.findOneAndUpdate(
    { _id: task._id, status: 'done', assignedTo: uid },
    { $set: { status: 'in_progress', startedAt: now }, $unset: { completedAt: '', durationMinutes: '' } }
  )
  if (!reopened) return false

  // Release what this task consumed (packing materials, flour draw, raw milling) so re-completing it
  // re-consumes cleanly instead of double-counting. Non-fatal — a release fault can't block the reopen.
  try { await releaseTaskConsumption(task, uid) }
  catch (err) { console.error('[releaseTaskConsumption] non-fatal:', err) }

  for (const dep of dependents) {
    if (dep.status === 'ready') {
      await Task.findByIdAndUpdate(dep._id, { $set: { status: 'locked' }, $unset: { readyAt: '' } })
    }
  }

  await ConfigAuditLog.create({
    orgId: task.orgId, scope: 'task', key: String(task._id), param: 'reopened',
    oldValue: task.completionData ?? null, newValue: null, changedBy: uid,
  })
  return true
}

// Recover a quarantined (qc_hold) job: re-open the failed quality gate for re-inspection and put
// the job back into the flow. The gate task goes `done(fail)` → `ready` (owner + prior result
// cleared, so any quality owner can re-test fresh), and the job `qc_hold` → `in_progress`. The
// downstream steps stayed `locked` (the fail skipped the unlock loop), so a passing re-test flows
// forward normally. Clears the standing qc_hold alarm. Caller owns the manager role guard.
export async function releaseHeldJob(jobId: string, orgId: string, uid: string): Promise<void> {
  const job = await ProductionJob.findOne({ _id: jobId, orgId })
  if (!job) throw new Error('Job not found')
  if (job.get('status') !== 'qc_hold') throw new Error('Job not held')
  const heldTaskId = job.get('heldByTask')
  if (!heldTaskId) throw new Error('No held task to re-inspect')

  const now = new Date()
  const reopened = await Task.findOneAndUpdate(
    { _id: heldTaskId, jobId: job._id, status: 'done' },
    { $set: { status: 'ready', readyAt: now }, $unset: { assignedTo: '', completedAt: '', durationMinutes: '', completionData: '' } },
  )
  if (!reopened) throw new Error('Held task is not re-openable')

  await ProductionJob.findByIdAndUpdate(job._id, {
    $set: { status: 'in_progress' },
    $unset: { holdReason: '', heldByTask: '', heldAt: '' },
  })
  await ConfigAuditLog.create({
    orgId, scope: 'job', key: String(job._id), param: 'status',
    oldValue: 'qc_hold', newValue: 'in_progress (released for re-inspection)', changedBy: uid,
  })
  // Clear the standing qc_hold alarm(s) for this job — the hold is being actioned.
  await SystemFlag.updateMany(
    { orgId, type: 'qc_hold', status: { $in: ['open', 'acknowledged'] }, 'payload.jobId': String(job._id) },
    { $set: { status: 'resolved', resolvedBy: uid, resolvedAt: now } },
  )
}

// Reopen a completed task so its owner can fix a mistake. Only allowed while no
// dependent task has started (in_progress/done) — re-locks the ready successors
// this completion had unlocked, and preserves completionData for form prefill.
export async function reopenTask(taskId: string, uid: string, roles: string[]) {
  const task = await Task.findById(taskId)
  if (!task) throw new Error('Task not found')
  if (!roles.includes(task.roleRequired)) throw new Error('Role mismatch')
  if (task.assignedTo !== uid) throw new Error('Not the owner')
  if (task.status !== 'done') throw new Error('Task is not done')

  const job = await ProductionJob.findById(task.jobId)
  if (!job || !['pending', 'in_progress'].includes(job.status as string)) throw new Error('Job not editable')

  const dependents = await Task.find({ jobId: task.jobId, dependsOn: task._id })
  if (dependents.some(d => d.status === 'in_progress' || d.status === 'done')) {
    throw new Error('A later step has already started')
  }

  const reopened = await reopenOneTask(task, uid)
  if (!reopened) throw new Error('Reopen failed — state changed concurrently')
}

// Reopen one step of a consolidated per-variety run: reopen the lead task normally, then
// fan out — reopen every sibling job's same-typed `done` task that is still actionable.
// Mirrors completeMergedRun in reverse. A sibling whose matching task isn't `done`, or whose
// own dependent has since started, is skipped (best-effort, not throwing) so a consolidated
// run isn't left half-reopened.
//
// Fan-out is best-effort / non-atomic but idempotent: each sibling reopen is status-guarded
// (reopenOneTask), so re-invoking after a partial failure safely resumes — siblings already
// reopened (not `done`) or with a started dependent are skipped.
export async function reopenMergedRun(leadTaskId: string, uid: string, roles: string[]) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  if (!CONSOLIDATABLE_TASK_TYPES.has(lead.taskType)) throw new Error('Task type is not consolidatable')
  if (!roles.includes(lead.roleRequired)) throw new Error('Role mismatch')
  if (lead.assignedTo !== uid) throw new Error('Not the owner')
  if (lead.status !== 'done') throw new Error('Task is not done')

  // Identify THIS specific run: the lead job of the merged batch. completeMergedRun stamps every
  // FOLLOWER task with completionData.leadJobId = the lead's job; the run's own lead task carries the
  // real figures and no leadJobId, so its run id is its own job. Any member resolves to the same id.
  const runLeadJobId = String((lead.get('completionData') as any)?.leadJobId ?? lead.jobId)

  // Reopen the clicked task through the normal path (role/owner/done/job-editable guards, the
  // dependent-started check, re-lock, audit).
  await reopenTask(leadTaskId, uid, roles)

  // Fan out to the OTHER members of THIS SAME RUN only — matched by recorded run membership, NOT by
  // variety. The old variety fan-out reopened every same-variety `done` task in active production,
  // i.e. unrelated jobs from other runs; and if any of those had a started downstream step, reopening
  // the run silently corrupted their state (or the lead's own throw aborted the whole thing). A run's
  // members are: the followers pointing at runLeadJobId, plus the lead task (its job IS runLeadJobId).
  const members = await Task.find({
    orgId: lead.orgId, taskType: lead.taskType, status: 'done', _id: { $ne: lead._id },
    $or: [{ 'completionData.leadJobId': runLeadJobId }, { jobId: runLeadJobId }],
  })
  // Skip members whose job has since shipped/closed: a terminal step (e.g. the post-run clean) has no
  // downstream task, so reopenOneTask's dependent-guard can't protect an already-dispatched order.
  const activeJobIds = new Set(
    (await ProductionJob.find({
      _id: { $in: members.map(m => m.jobId) }, status: { $in: ['pending', 'in_progress'] },
    }).select('_id')).map(j => String(j._id)),
  )
  for (const t of members) {
    if (!activeJobIds.has(String(t.jobId))) continue
    // reopenOneTask skips (returns false) if a dependent has started or state changed — best-effort.
    await reopenOneTask(t, uid)
  }
}
