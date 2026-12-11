import { Router } from 'express'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import User from '../models/User'
import { startTask, completeTask, reopenTask, completeMergedRun, reopenMergedRun, startMergedRun, releaseMergedRun, forceReleaseMergedRun } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'
import { skillMatchesTask, TASK_TYPE_SKILLS } from '../services/skills'
import { evaluateTask, evaluateBlend } from '../services/availability'
import { rawMaterialIdByVariety } from '../services/rawIdentity'
import { shortNameMap } from '../services/clientShortNames'
import { OUTPUT_PRODUCING_TASKS, recordedTaskOutput } from '../services/taskOutput'
import { recordCompletionVariance } from '../services/completionVariance'
import { parseInspectionPhotos } from '../services/photos'
import { specSubjectForTask, loadSpecs, evaluateReadings, isOverride } from '../services/qualitySpec'
import GrainLot from '../models/GrainLot'
import { isExpired } from '../services/expiry'

// Packing steps whose completion is gated on live material capacity (the "0 of N units" block) and
// reconciled against target on completion (under/over variance alarm).
// Packing steps whose live capacity + running count the queue surfaces, and which raise a
// completion-variance alarm on partial/over completion.
const PACK_TRACKED = new Set(['packer_fill_pouches', 'packer_code_all_pouches', 'packer_box_and_carton'])
// Of those, the steps that DRAW FLOUR and are HARD-blocked at completion when on-hand can't cover the
// units still owed (restored after the staged-rollout soft period). Coding is intentionally excluded —
// it's a root track that consumes no flour. The terminal Pack card is the merged flour-draw step for
// new-graph jobs; evaluateTask only counts flour there when the job has no separate fill task, so
// legacy (fill-bearing) jobs never spuriously block on the Pack card.
const FLOUR_GATED = new Set(['packer_fill_pouches', 'packer_box_and_carton'])

// The five mandatory sensory attributes on the Intermediate Goods Quality Check, and their max
// length. Mirrors SENSORY_FIELDS / SENSORY_FIELD_MAX in frontend/src/tasks/forms/MoistureForm.tsx.
const SENSORY_FIELD_MAX = 200
const SENSORY_FIELDS = ['appearance', 'aroma', 'tearability', 'mouthfeel', 'taste'] as const

const router = Router()

// Dispatch (legacy dispatcher_dispatch task) is handled by supervisors + managers — the dispatcher
// role was retired and dispatch moved to the page-based Prepare Dispatch / Review / History flow.
const DISPATCH_ROLES = ['supervisor', 'ops_manager', 'plant_manager', 'quality_manager']
// The "All Tasks" manager view (see everyone's tasks, assign/release) is plant + ops managers only.
const MGR_ROLES = ['plant_manager', 'ops_manager']
const isMgr = (res: { locals: { roles?: string[] } }) => (res.locals.roles ?? []).some(r => MGR_ROLES.includes(r))

// Attach each populated job's curated SKU short label (ClientSkuMapping.shortLabel, keyed by
// clientSku) so task cards can show a concise name instead of the long `product` string.
// Read-time join (not denormalized) so admin edits to a short label reflect immediately.
export async function withSkuShortLabel(orgId: string, tasks: any[]): Promise<any[]> {
  const skus = [...new Set(tasks.map(t => t.jobId?.clientSku).filter(Boolean))]
  const maps = skus.length
    ? await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel mrp')
    : []
  const bySku = new Map<string, string>()
  const mrpBySku = new Map<string, number>()
  for (const m of maps) {
    const s = m.get('shortLabel'); if (s) bySku.set(m.get('clientSku'), s)
    const mr = m.get('mrp'); if (mr != null) mrpBySku.set(m.get('clientSku'), Number(mr)) // #13: pre-fill release MRP
  }
  // Derived (not stored): the RawMaterial each job's product draws from, resolved via ProductConfig —
  // so grain-lot pickers (GrainInspectionForm, IncomingRibbon) scope by the material's identity, not by
  // the fragile varietyKey === grainVariety guess that breaks for products like besan→chana-dal.
  const rawIdByVariety = await rawMaterialIdByVariety(orgId, tasks.map(t => t.jobId?.grainVariety))
  return tasks.map(t => {
    const o = t.toObject()
    if (o.jobId?.clientSku && bySku.has(o.jobId.clientSku)) o.jobId.skuShortLabel = bySku.get(o.jobId.clientSku)
    if (o.jobId?.clientSku && mrpBySku.has(o.jobId.clientSku)) o.jobId.skuMrp = mrpBySku.get(o.jobId.clientSku)
    if (o.jobId?.grainVariety) {
      const rid = rawIdByVariety.get(o.jobId.grainVariety)
      if (rid) o.jobId.resolvedRawMaterialId = rid
    }
    return o
  })
}
export function canDoTask(roles: string[], task: { roleRequired: string; taskType: string }): boolean {
  if (roles.includes(task.roleRequired)) return true
  if (task.taskType === 'dispatcher_dispatch' && roles.some(r => DISPATCH_ROLES.includes(r))) return true
  return false
}

// Skill gate: every skill-mapped packer task type is hard-gated on holding a matching skill — the
// server-side mirror of the /my visibility filter (a worker only sees task types they're skilled
// for; this rejects a direct/stale start of one they aren't). canDoTask stays role-only (skills
// never widen access); this NARROWS it. Returns 'skill_required' if the caller lacks the skill, else
// null. Task types with no skill mapping (miller/siever/QM/dispatch) are never gated. Only hits the
// DB for skill-mapped task types.
export async function skillGateError(uid: string, taskType: string, fillMethod?: 'machine' | 'manual' | null): Promise<string | null> {
  if (!TASK_TYPE_SKILLS[taskType]) return null
  const u = await User.findOne({ firebaseUid: uid }).select('skills').lean()
  const skills = (u?.skills as string[] | undefined) ?? []
  return skillMatchesTask(skills, { taskType, fillMethod }) ? null : 'skill_required'
}

// My tasks — ready tasks for my roles, plus in-progress tasks *I* started (+ dispatch for
// Live material availability for a set of gated packing tasks the queue is showing. Returns, per
// task, the capacity (maxUnits), units still owed (remaining), a derived `blocked` flag (0 capacity
// with units owed → goes to the "Waiting on materials" section), and the short inputs. Cheap: only
// the caller's handful of visible gated tasks.
router.get('/availability', requireAuth, async (req, res) => {
  const ids = String(req.query.taskIds ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (!ids.length) return res.json({})
  // Blend mix reports component availability via evaluateBlend (intermediate flours + additives);
  // the packing tasks (MATERIAL_GATED) via evaluateTask. Same normalized shape either way.
  const tasks = await Task.find({
    _id: { $in: ids }, orgId: res.locals.orgId,
    // W4: the terminal Pack card (packer_box_and_carton) is the merged fill/seal/carton flour-draw
    // step for new-graph jobs, so it reports live flour+packing capacity here too. packer_apply_labels
    // has no material gate, but it's probed so the card can show its done/target running count.
    taskType: { $in: [...PACK_TRACKED, 'packer_apply_labels', 'blender_blend_mix'] },
  }).select('jobId taskType').lean()
  const jobIds = [...new Set(tasks.map(t => String(t.jobId)))]
  const jobs = jobIds.length
    ? await ProductionJob.find({ _id: { $in: jobIds } }).select('clientSku targetUnits grainVariety packSizeGrams productionMode qty').lean()
    : []
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  // Evaluated independently per task (read-only stock math, no shared state) — run concurrently so
  // one slow evaluation doesn't serialize the whole batch. A stuck sequential loop here (24 tasks ×
  // one round-trip each) is what starved Cloud Run capacity and produced site-wide 503s on 2026-08-17.
  const entries = await Promise.all(tasks.map(async t => {
    const job = jobById.get(String(t.jobId))
    if (!job) return null
    let a: { maxUnits: number; remaining: number; shortages: unknown[] }
    if (t.taskType === 'blender_blend_mix') {
      const b = await evaluateBlend(res.locals.orgId, {
        _id: job._id, grainVariety: job.grainVariety as string | null, qty: job.qty as number | null,
      })
      a = { maxUnits: b.maxKg, remaining: b.remaining, shortages: b.shortages }
    } else {
      a = await evaluateTask(res.locals.orgId, {
        _id: job._id, clientSku: job.clientSku as string | null, targetUnits: job.targetUnits as number | null,
        grainVariety: job.grainVariety as string | null, packSizeGrams: job.packSizeGrams as number | null,
        productionMode: job.productionMode as string | null,
      }, t.taskType as string)
    }
    // Only flour-drawing steps (and the blend) hard-block, so only they surface as "Waiting on
    // materials". Coding / apply-labels are probed for their running count but never flagged blocked.
    const gated = FLOUR_GATED.has(t.taskType as string) || t.taskType === 'blender_blend_mix'
    return [String(t._id), { maxUnits: a.maxUnits, remaining: a.remaining, blocked: gated && a.maxUnits <= 0 && a.remaining > 0, shortages: a.shortages }] as const
  }))
  const out: Record<string, { maxUnits: number; remaining: number; blocked: boolean; shortages: unknown[] }> = {}
  for (const e of entries) if (e) out[e[0]] = e[1]
  res.json(out)
})

// packer/dispatcher). A task another worker has already started is theirs: it drops off everyone
// else's list to cut clutter and prevent two people grabbing the same job.
router.get('/my', requireAuth, async (req, res) => {
  const roles = res.locals.roles as string[]
  const canDispatch = roles.some(r => DISPATCH_ROLES.includes(r))
  const roleFilter = canDispatch
    ? { $or: [{ roleRequired: { $in: roles } }, { taskType: 'dispatcher_dispatch' }] }
    : { roleRequired: { $in: roles } }
  const statusFilter = {
    $or: [
      { status: 'ready' },
      { status: 'in_progress', assignedTo: res.locals.uid },
    ],
  }
  const tasks = await Task.find({
    orgId: res.locals.orgId,
    $and: [roleFilter, statusFilter],
  } as any).populate('jobId').sort({ sequence: 1 })

  // Personalized load-time ranking (WS-6 21b): skill affinity first, then urgency, then sequence.
  // Only packers have skills, so other roles fall through to urgency/sequence unchanged. The client
  // (TaskQueue) sorts newly-arriving cards by this `rank`; the frozen order is set per page load.
  const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()
  const skills = (u?.skills as string[] | undefined) ?? []
  // Skill visibility gate: a worker sees a skill-mapped task type only if they hold a matching skill
  // (don't-have-the-skill → don't see the card, rather than seeing it and erroring on start). Task
  // types with no skill mapping (miller/siever/QM/dispatch) pass through untouched; a packer with no
  // skills therefore sees nothing skill-mapped. Fill is one type split by method (machine vs manual).
  const all = await withSkuShortLabel(res.locals.orgId, tasks)
  const out = all.filter(o => (o.status === 'in_progress' && o.assignedTo === res.locals.uid) || !TASK_TYPE_SKILLS[o.taskType] || skillMatchesTask(skills, { taskType: o.taskType, fillMethod: o.fillMethod }))
  const dueMs = (o: any) => {
    const d = o.dueDate ?? o.jobId?.deliveryDeadline ?? o.jobId?.expiryDate
    return d ? new Date(d).getTime() : Infinity
  }
  out.sort((a, b) => {
    const am = skillMatchesTask(skills, { taskType: a.taskType, fillMethod: a.fillMethod }) ? 0 : 1
    const bm = skillMatchesTask(skills, { taskType: b.taskType, fillMethod: b.fillMethod }) ? 0 : 1
    if (am !== bm) return am - bm
    const ad = dueMs(a), bd = dueMs(b)
    if (ad !== bd) return ad - bd
    return (a.sequence ?? 0) - (b.sequence ?? 0)
  })
  out.forEach((o, i) => { o.rank = i })
  res.json(out)
})

// My completed tasks that show in the "Completed" section. Two kinds:
//  • in-flight jobs (pending/in_progress): reopenable if no dependent has started.
//  • the TERMINAL cartoning task of a completed-but-not-yet-dispatched job: surfaced too (#2) so the
//    last step lands in the Completed section instead of vanishing — but NOT reopenable (FG already
//    booked). Marked `canReopen:false` so the card hides the Reopen button + shows the challan note.
// Siever sequence steps that are NOT independently reopenable: only the Sieve Run (the data step) is.
// The terminal post-run clean has no downstream task, so it's trivially "reopenable" and used to be what
// a reopen landed on — reopening it re-logged nothing. Setup/log-choker aren't data the siever reopens
// to fix a run either. Restricting to the run makes "reopen the sieve run" reopen the run (case A).
const SIEVER_NON_RUN_STEPS = new Set(['siever_sieve_setup', 'siever_log_choker', 'siever_clean_sieve_post_run'])

const COMPLETED_WINDOW_DAYS = 15

router.get('/reopenable', requireAuth, async (req, res) => {
  const { orgId, uid } = res.locals
  // Scope the Completed section: tasks this worker finished in the last COMPLETED_WINDOW_DAYS days.
  // (Was a weekly Sunday reset "matching the short-id reset" — but short codes no longer reset weekly,
  // so that cutoff was obsolete.) Jobs whose PO has since shipped/closed are KEPT (view-only, not
  // reopenable) so the worker still sees what they did.
  const windowStart = new Date(Date.now() - COMPLETED_WINDOW_DAYS * 864e5)
  const done = await Task.find({ orgId, assignedTo: uid, status: 'done', completedAt: { $gte: windowStart } })
    .populate('jobId').sort({ completedAt: -1 })
  const out = []
  for (const t of done) {
    const job = t.jobId as unknown as { status?: string } | null
    if (!job) continue
    if (SIEVER_NON_RUN_STEPS.has(t.taskType)) continue   // only the Sieve Run is siever-reopenable
    const jobStatus = job.status ?? ''
    const inFlight = ['pending', 'in_progress'].includes(jobStatus)
    const terminalCompleted = jobStatus === 'completed' && (t.taskType === 'packer_box_and_carton' || t.taskType === 'qm_qc_gate_2')
    // Every completed step this worker did stays in the Completed section for orientation — including
    // steps on jobs whose PO has since shipped/closed. Reopen is only OFFERED (canReopen) when it's
    // still safe: the job is in-flight, it's not a terminal step, and no downstream task has started
    // yet (reopening after a dependent started, or on a shipped/closed job, would break the chain).
    let canReopen = false
    if (inFlight && !terminalCompleted) {
      const started = await Task.exists({
        jobId: t.jobId, dependsOn: t._id, status: { $in: ['in_progress', 'done'] },
      })
      canReopen = !started
    }
    const o = t.toObject() as any
    o.canReopen = canReopen
    out.push(o)
  }
  res.json(out)
})

// All tasks for a job
router.get('/job/:jobId', requireAuth, async (req, res) => {
  const tasks = await Task.find({ jobId: req.params.jobId, orgId: res.locals.orgId })
    .sort({ sequence: 1 })
  res.json(tasks)
})

// Start a task
router.post('/:id/start', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (!canDoTask(res.locals.roles, task)) return res.status(403).json({ error: 'Role mismatch' })
    const gateErr = await skillGateError(res.locals.uid, task.get('taskType'), task.get('fillMethod'))
    if (gateErr) return res.status(403).json({ error: gateErr })
    // Assembly-blend start gate: don't let a blend begin with no component stock (kg-based, mirrors
    // the packing flour gate). Surfaces the scarce component as a shortage list. Restored after the
    // staged-rollout soft period.
    if (task.get('taskType') === 'blender_blend_mix') {
      const job = await ProductionJob.findById(task.get('jobId'))
      if (job) {
        const a = await evaluateBlend(res.locals.orgId, { _id: job._id, grainVariety: job.get('grainVariety'), qty: job.get('qty') })
        if (a.maxKg === 0 && a.remaining > 0) {
          return res.status(409).json({ error: 'task_blocked_insufficient_material', shortages: a.shortages })
        }
      }
    }
    await startTask(req.params.id as string, res.locals.uid, res.locals.displayName || '', res.locals.orgId)
    res.json({ ok: true })
  } catch (err: any) {
    console.error('[task start]', err)
    res.status(400).json({ error: 'task_start_failed' })
  }
})

// Complete a task
router.post('/:id/complete', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (!canDoTask(res.locals.roles, task)) return res.status(403).json({ error: 'Role mismatch' })
    const gateErr = await skillGateError(res.locals.uid, task.get('taskType'), task.get('fillMethod'))
    if (gateErr) return res.status(403).json({ error: gateErr })
    // #8a: ticking "Machine" on the Pack card's fill step needs the machine_fill capability. The card
    // itself is open to all packers; only the machine option is gated, re-checked here server-side.
    if (task.get('taskType') === 'packer_box_and_carton' && req.body?.completionData?.fillMethod === 'machine') {
      const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()
      if (!(((u?.skills as string[] | undefined) ?? []).includes('machine_fill'))) {
        return res.status(403).json({ error: 'machine_skill_required' })
      }
    }
    // Intermediate Goods Quality Check: the five sensory attributes are mandatory HACCP evidence (they
    // print on the traceability report), so the client-side "required" is re-checked here. Each capped.
    if (task.get('taskType') === 'qm_flour_moisture_test') {
      const cd = (req.body?.completionData ?? {}) as Record<string, unknown>
      for (const k of SENSORY_FIELDS) {
        const val = String(cd[k] ?? '').trim()
        if (!val) return res.status(400).json({ error: 'sensory_notes_required' })
        if (val.length > SENSORY_FIELD_MAX) return res.status(400).json({ error: 'sensory_notes_too_long' })
      }
    }
    // Grain inspection (and its outsourced twin): photo evidence is mandatory WHEN the grain is tested
    // (tagged per reading, so an auditor can see which picture backs which number). But a "Proceed w/o
    // test" verdict (result:'not_tested') has no reading to evidence, so it isn't forced to carry a
    // photo. Re-checked here, not just in the form.
    if (task.get('taskType') === 'qm_grain_inspection' || task.get('taskType') === 'qm_incoming_goods_check') {
      const result = String((req.body?.completionData ?? {}).result ?? '')
      if (result !== 'not_tested' && !parseInspectionPhotos(req.body?.completionData?.inspectionPhotos).length) {
        return res.status(400).json({ error: 'inspection_photo_required' })
      }
      // Lot-expiry hard block at declaration: reject up-front with a clear message if the operator
      // declares an EXPIRED lot, rather than accepting it and surfacing a downstream shortfall flag.
      const declared = Array.isArray(req.body?.completionData?.declaredLots) ? req.body.completionData.declaredLots as any[] : []
      const declaredIds = [...new Set(declared.map(d => String(d?.lotId ?? '')).filter(Boolean))]
      if (declaredIds.length) {
        const now = new Date()
        const lots = await GrainLot.find({ orgId: res.locals.orgId, lotId: { $in: declaredIds } }).select('lotId expiresAt').lean()
        const expired = lots.filter(l => isExpired((l as any).expiresAt, now)).map(l => String(l.lotId))
        if (expired.length) return res.status(409).json({ error: 'lot_expired', lots: expired })
      }
    }
    // Conformance gate: passing a check while a reading is out of spec is ALLOWED but never silent —
    // it requires a written justification, which the Quality dashboard then surfaces. Advisory by
    // design: limits are newly entered and some will be wrong, so the first phase records the
    // disagreement rather than blocking the floor. Re-checked here, not just in the form.
    {
      const cd = (req.body?.completionData ?? {}) as Record<string, unknown>
      const subject = specSubjectForTask(task.get('taskType'), null, cd)
        ?? (task.get('taskType') === 'qm_flour_moisture_test'
          ? specSubjectForTask('qm_flour_moisture_test',
              await ProductionJob.findById(task.get('jobId')).select('grainVariety').lean() as any, cd)
          : null)
      if (subject) {
        const summary = evaluateReadings(await loadSpecs(res.locals.orgId, subject.stage, subject.subjectRef), cd)
        if (isOverride(summary, cd.result) && !String(cd.overrideNote ?? '').trim()) {
          return res.status(400).json({
            error: 'override_note_required',
            outOfSpec: summary.outOfSpec.map(r => ({ parameter: r.parameter, value: r.value, min: r.min, max: r.max })),
          })
        }
      }
    }
    // Material capacity gate: a gated packing task with zero capacity and units still owed cannot be
    // completed (the "0 of N" block). Derived live from stock; a stocked task passes straight through.
    const taskType = task.get('taskType') as string
    let varianceCtx: { jobId: string; target: number; label: string } | null = null
    if (PACK_TRACKED.has(taskType)) {
      const job = await ProductionJob.findById(task.get('jobId'))
      if (job) {
        const avail = await evaluateTask(res.locals.orgId, {
          _id: job._id, clientSku: job.get('clientSku'), targetUnits: job.get('targetUnits'),
          grainVariety: job.get('grainVariety'), packSizeGrams: job.get('packSizeGrams'),
          productionMode: job.get('productionMode'),
        }, taskType)
        // Hard flour block: a flour-drawing step (the fill, or the terminal Pack card for merged-graph
        // jobs) can't complete when on-hand flour can't cover the units still owed. Coding is excluded
        // (FLOUR_GATED), so it still records variance below without being blocked.
        if (FLOUR_GATED.has(taskType) && avail.maxUnits === 0 && avail.remaining > 0) {
          return res.status(409).json({ error: 'task_blocked_insufficient_material', shortages: avail.shortages })
        }
        varianceCtx = {
          jobId: String(job._id), target: Number(job.get('targetUnits')) || 0,
          label: (job.get('shortId') as string) || (job.get('clientSku') as string) || 'job',
        }
      }
    }
    // Zero-output gate: an output-producing step (milling/sieving/blending + the pouch-prep stages)
    // cannot be completed with NOTHING recorded — a done task unlocks its dependents, and unlocking on
    // zero output advances the job while the station is actually stalled. DB-derived (mill runs / sub-
    // lots / pack tallies), so an empty completionData can't slip a phantom "done" through. Runs AFTER
    // the material gate so "no flour to make any units" wins over the vaguer "nothing recorded". QC
    // gates, inspections, batch-code, cleaning and dispatch produce no unit and are excluded.
    if (OUTPUT_PRODUCING_TASKS.has(taskType)) {
      const produced = await recordedTaskOutput(res.locals.orgId, String(task.get('jobId')), taskType)
      if (produced <= 0) return res.status(409).json({ error: 'task_blocked_zero_output', taskType })
    }
    const { completedRole, nextRoles } = await completeTask(req.params.id as string, req.body.completionData || {}, res.locals.uid, res.locals.displayName || '')
    // Partial/over completions advance the job but raise a variance alarm for management.
    if (varianceCtx) {
      await recordCompletionVariance(res.locals.orgId, varianceCtx.jobId, req.params.id as string, taskType, varianceCtx.target, varianceCtx.label)
        .catch(e => console.error('[completion variance]', e))
    }
    res.json({ ok: true, completedRole, nextRoles })
  } catch (err: any) {
    console.error('[task complete]', err)
    res.status(400).json({ error: 'task_complete_failed' })
  }
})

// Save DRAFT completionData on an in-progress task so once-per-card entries (e.g. sieve setup: mesh /
// integrity / pre-run clean) survive a page reload instead of resetting — the form rehydrates from
// completionData (the same field `prior` reads for reopened tasks). Assigned worker only; merges into
// the existing completionData. Never advances the task — completion still goes through /complete.
router.patch('/:id/draft', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (task.get('assignedTo') !== res.locals.uid) return res.status(403).json({ error: 'not_assigned' })
    if (task.get('status') !== 'in_progress') return res.status(409).json({ error: 'not_in_progress' })
    const draft = req.body?.completionData
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return res.status(400).json({ error: 'bad_draft' })
    await Task.findByIdAndUpdate(task._id, { $set: { completionData: { ...(task.get('completionData') || {}), ...draft } } })
    res.json({ ok: true })
  } catch (err) {
    console.error('[task draft]', err)
    res.status(400).json({ error: 'task_draft_failed' })
  }
})

// Start a consolidated per-variety run (miller/siever queues only): claims the lead AND its
// near-horizon siblings for this worker, so the run drops off every other worker's (and shift's)
// list — the run-card analogue of /start. snapshotJobIds scopes the claim to the jobs shown on the
// card (same validation as merged-complete); absent/malformed falls back to the broad variety sweep.
router.post('/:id/merged-start', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (!canDoTask(res.locals.roles, task)) return res.status(403).json({ error: 'Role mismatch' })
    const snap = req.body.snapshotJobIds
    const snapshotJobIds = Array.isArray(snap) && snap.every((id: unknown) => typeof id === 'string')
      ? (snap as string[]) : undefined
    await startMergedRun(req.params.id as string, res.locals.uid, res.locals.displayName || '', res.locals.orgId, snapshotJobIds)
    res.json({ ok: true })
  } catch (err: any) {
    console.error('[task merged-start]', err)
    res.status(400).json({ error: 'task_start_failed' })
  }
})

// Complete one step of a consolidated per-variety run (miller/siever queues only).
router.post('/:id/merged-complete', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (!canDoTask(res.locals.roles, task)) return res.status(403).json({ error: 'Role mismatch' })
    // Snapshot of the same-variety jobs the operator saw on the card; scopes the fan-out so a
    // PO that became actionable after the card was built isn't silently swept in. Validated to
    // a string[] here; an absent/malformed value falls back to the legacy broad sweep.
    const snap = req.body.snapshotJobIds
    const snapshotJobIds = Array.isArray(snap) && snap.every((id: unknown) => typeof id === 'string')
      ? (snap as string[]) : undefined
    // Zero-output gate (same rule as /complete): a merged miller/siever run whose lead recorded no
    // output has produced nothing to pass forward, so it can't be marked done.
    const mtype = task.get('taskType') as string
    if (OUTPUT_PRODUCING_TASKS.has(mtype)) {
      const produced = await recordedTaskOutput(res.locals.orgId, String(task.get('jobId')), mtype)
      if (produced <= 0) return res.status(409).json({ error: 'task_blocked_zero_output', taskType: mtype })
    }
    await completeMergedRun(req.params.id as string, req.body.completionData || {}, res.locals.uid, res.locals.displayName || '', snapshotJobIds)
    res.json({ ok: true })
  } catch (err: any) {
    console.error('[task merged-complete]', err)
    res.status(400).json({ error: 'task_complete_failed' })
  }
})

// Release an in-progress task back to the pool (abandonment: emergency, pulled away, etc.). Atomic +
// owner-scoped: only the worker who claimed it can release it. Partial work (pack tallies, etc.) is
// keyed by job/taskType, not the owner, so it survives — the next worker continues where this one left
// off. The task returns to `ready` and resurfaces to same-role peers as an "incomplete task" ribbon.
router.post('/:id/release', requireAuth, async (req, res) => {
  try {
    const now = new Date()
    const updated = await Task.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'in_progress', assignedTo: res.locals.uid } as any,
      { $set: { status: 'ready', readyAt: now, releasedAt: now }, $unset: { assignedTo: '', assignedToName: '', startedAt: '' } },
    )
    if (!updated) return res.status(400).json({ error: 'not_releasable' }) // not yours / not in progress
    res.json({ ok: true })
  } catch (err) {
    console.error('[task release]', err)
    res.status(400).json({ error: 'task_release_failed' })
  }
})

// Release a whole consolidated run back to the pool (run-card analogue of /release). Owner-scoped:
// returns the lead + every sibling this worker claimed for the variety to `ready` for peers/next shift.
router.post('/:id/merged-release', requireAuth, async (req, res) => {
  try {
    await releaseMergedRun(req.params.id as string, res.locals.uid, res.locals.orgId)
    res.json({ ok: true })
  } catch (err) {
    console.error('[task merged-release]', err)
    res.status(400).json({ error: 'task_release_failed' })
  }
})

// Reopen a completed task to correct a mistake
router.post('/:id/reopen', requireAuth, async (req, res) => {
  try {
    await reopenTask(req.params.id as string, res.locals.uid, res.locals.roles)
    res.json({ ok: true })
  } catch (err) {
    console.error('[task reopen]', err)
    res.status(400).json({ error: 'task_reopen_failed' })
  }
})

// Reopen one step of a consolidated per-variety run (miller/siever queues only).
router.post('/:id/merged-reopen', requireAuth, async (req, res) => {
  try {
    await reopenMergedRun(req.params.id as string, res.locals.uid, res.locals.roles)
    res.json({ ok: true })
  } catch (err) {
    console.error('[task merged-reopen]', err)
    res.status(400).json({ error: 'task_reopen_failed' })
  }
})

// ── Manager "All Tasks" view ──────────────────────────────────────────────────────────────────────
// Every active task (ready + in-progress) with who has it, plus the worker roster for assignment.
router.get('/all', requireAuth, async (_req, res) => {
  if (!isMgr(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const [tasks, users, shortNames] = await Promise.all([
    Task.find({ orgId, status: { $in: ['ready', 'in_progress'] } })
      .populate('jobId', 'shortId product grainVariety deliveryDeadline status clientSku clientName clientGstin')
      .sort({ taskType: 1, createdAt: 1 }).lean(),
    User.find({ orgId, isActive: { $ne: false } }).select('firebaseUid displayName roles skills').sort({ displayName: 1 }).lean(),
    shortNameMap(orgId),
  ])
  // Floor-facing SKU label per clientSku (same source as the PO tracker), so cards read "Sharb 1kg"
  // rather than the bare product/grain.
  const skus = [...new Set(tasks.map(t => (t.jobId as any)?.clientSku as string).filter(Boolean))]
  const skuMaps = skus.length ? await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel productLabel').lean() : []
  const labelBySku = new Map<string, string>()
  // Prefer the short floor label; fall back to the (required) full productLabel so the SKU name always
  // shows — e.g. "Sharbati 1kg Pouch" — rather than the bare product.
  for (const m of skuMaps) { const l = (m.shortLabel || m.productLabel) as string | undefined; if (l) labelBySku.set(m.clientSku as string, l) }
  // Client roster present in the current task set — keyed by GSTIN (the de-facto client key), for the filter.
  const clientByGstin = new Map<string, string>()
  for (const t of tasks) {
    const j = t.jobId as any
    if (j?.clientGstin && !clientByGstin.has(j.clientGstin)) clientByGstin.set(j.clientGstin, j.clientName ?? j.clientGstin)
  }
  const roster = users.map(u => ({ uid: u.firebaseUid as string, displayName: u.displayName as string, roles: (u.roles as string[]) ?? [], skills: (u.skills as string[]) ?? [] }))
  // Eligible for a task = the worker's role covers it AND (no skill gate, or they hold the skill) — the
  // same rule that governs whether the worker would see/do the task on their own queue. No fallback.
  const eligibleFor = (taskType: string, roleRequired: string, fillMethod?: 'machine' | 'manual') =>
    roster.filter(w => w.roles.includes(roleRequired) && (!TASK_TYPE_SKILLS[taskType] || skillMatchesTask(w.skills, { taskType, fillMethod }))).map(w => w.uid)
  res.json({
    tasks: tasks.map(t => {
      const j = t.jobId as any
      return {
        _id: String(t._id), taskType: t.taskType, roleRequired: t.roleRequired, status: t.status,
        assignedTo: (t as any).assignedTo ?? null, assignedToName: (t as any).assignedToName ?? null,
        eligibleUids: eligibleFor(t.taskType as string, t.roleRequired as string, (t as any).fillMethod),
        job: j ? {
          shortId: j.shortId ?? null,
          product: j.product ?? null, grainVariety: j.grainVariety ?? null,
          skuLabel: labelBySku.get(j.clientSku) ?? null,
          clientName: j.clientName ?? null, clientGstin: j.clientGstin ?? null,
          deliveryDeadline: j.deliveryDeadline ?? null,
        } : null,
      }
    }),
    workers: roster.map(w => ({ uid: w.uid, displayName: w.displayName, roles: w.roles })),
    clients: [...clientByGstin.entries()]
      .map(([clientGstin, clientName]) => ({ clientGstin, clientName, clientShortName: shortNames.get(clientGstin) ?? null }))
      .sort((a, b) => a.clientName.localeCompare(b.clientName)),
  })
})

// Assign a READY task to a worker (manager override; bypasses the skill gate). startTask is atomic
// (ready + unassigned → in-progress + assignee) and throws if the task is no longer available.
router.post('/:id/assign', requireAuth, async (req, res) => {
  if (!isMgr(res)) return res.status(403).json({ error: 'forbidden' })
  const uid = String(req.body?.uid || '')
  if (!uid) return res.status(400).json({ error: 'uid_required' })
  const worker = await User.findOne({ orgId: res.locals.orgId, firebaseUid: uid }).select('displayName').lean()
  if (!worker) return res.status(400).json({ error: 'unknown_worker' })
  try {
    await startTask(req.params.id as string, uid, (worker.displayName as string) || '', res.locals.orgId)
    res.json({ ok: true })
  } catch {
    return res.status(409).json({ error: 'not_assignable' })   // no longer ready / already claimed
  }
})

// Force-release ANY in-progress task back to the pool (manager override; not scoped to the owner).
router.post('/:id/force-release', requireAuth, async (req, res) => {
  if (!isMgr(res)) return res.status(403).json({ error: 'forbidden' })
  const now = new Date()
  const t = await Task.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'in_progress' } as any,
    { $set: { status: 'ready', readyAt: now, releasedAt: now }, $unset: { assignedTo: '', assignedToName: '', startedAt: '' } },
  )
  if (!t) return res.status(409).json({ error: 'not_releasable' })
  res.json({ ok: true })
})

// Assign a WHOLE consolidated mill/sieve run to a worker (manager override). startMergedRun claims the
// lead + all same-variety ready siblings of that task type.
router.post('/:id/assign-run', requireAuth, async (req, res) => {
  if (!isMgr(res)) return res.status(403).json({ error: 'forbidden' })
  const uid = String(req.body?.uid || '')
  if (!uid) return res.status(400).json({ error: 'uid_required' })
  const worker = await User.findOne({ orgId: res.locals.orgId, firebaseUid: uid }).select('displayName').lean()
  if (!worker) return res.status(400).json({ error: 'unknown_worker' })
  try {
    await startMergedRun(req.params.id as string, uid, (worker.displayName as string) || '', res.locals.orgId)
    res.json({ ok: true })
  } catch {
    return res.status(409).json({ error: 'not_assignable' })
  }
})

// Force-release a WHOLE consolidated mill/sieve run back to the pool (manager override, any owner).
router.post('/:id/force-release-run', requireAuth, async (req, res) => {
  if (!isMgr(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const released = await forceReleaseMergedRun(req.params.id as string, res.locals.orgId)
    if (released === 0) return res.status(409).json({ error: 'not_releasable' })
    res.json({ ok: true, released })
  } catch {
    return res.status(400).json({ error: 'release_run_failed' })
  }
})

export default router
