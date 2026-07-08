import { Router } from 'express'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import User from '../models/User'
import { startTask, completeTask, reopenTask, completeMergedRun, reopenMergedRun, startMergedRun, releaseMergedRun } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'
import { skillMatchesTask, TASK_TYPE_SKILLS } from '../services/skills'
import { evaluateTask, evaluateBlend } from '../services/availability'
import { recordCompletionVariance } from '../services/completionVariance'
import { expectedMinutesFor, loadDurationOverrides } from '../services/durations'
import { emitFlag } from '../services/flags'

// Packing steps whose completion is gated on live material capacity (the "0 of N units" block) and
// reconciled against target on completion (under/over variance alarm).
const MATERIAL_GATED = new Set(['packer_fill_pouches', 'packer_code_all_pouches'])

const router = Router()

// Dispatch is claimable by either packer or dispatcher (the packing team also dispatches).
const DISPATCH_ROLES = ['packer', 'dispatcher']

// Attach each populated job's curated SKU short label (ClientSkuMapping.shortLabel, keyed by
// clientSku) so task cards can show a concise name instead of the long `product` string.
// Read-time join (not denormalized) so admin edits to a short label reflect immediately.
export async function withSkuShortLabel(orgId: string, tasks: any[]): Promise<any[]> {
  const skus = [...new Set(tasks.map(t => t.jobId?.clientSku).filter(Boolean))]
  if (!skus.length) return tasks.map(t => t.toObject())
  const maps = await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel mrp')
  const bySku = new Map<string, string>()
  const mrpBySku = new Map<string, number>()
  for (const m of maps) {
    const s = m.get('shortLabel'); if (s) bySku.set(m.get('clientSku'), s)
    const mr = m.get('mrp'); if (mr != null) mrpBySku.set(m.get('clientSku'), Number(mr)) // #13: pre-fill release MRP
  }
  return tasks.map(t => {
    const o = t.toObject()
    if (o.jobId?.clientSku && bySku.has(o.jobId.clientSku)) o.jobId.skuShortLabel = bySku.get(o.jobId.clientSku)
    if (o.jobId?.clientSku && mrpBySku.has(o.jobId.clientSku)) o.jobId.skuMrp = mrpBySku.get(o.jobId.clientSku)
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
// DB for skill-mapped task types. Fill is one task type split by method (machine vs manual).
export async function skillGateError(uid: string, taskType: string, fillMethod?: 'machine' | 'manual' | null, overridden?: boolean): Promise<string | null> {
  if (!TASK_TYPE_SKILLS[taskType]) return null
  // A mid-run method switch is warn-not-block: the manager was alarmed, so don't hard-gate completion
  // on the target fill skill the switcher may not hold.
  if (taskType === 'packer_fill_pouches' && overridden) return null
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
    taskType: { $in: [...MATERIAL_GATED, 'packer_box_and_carton', 'packer_apply_labels', 'blender_blend_mix'] },
  }).select('jobId taskType').lean()
  const jobIds = [...new Set(tasks.map(t => String(t.jobId)))]
  const jobs = jobIds.length
    ? await ProductionJob.find({ _id: { $in: jobIds } }).select('clientSku targetUnits grainVariety packSizeGrams productionMode qty').lean()
    : []
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const out: Record<string, { maxUnits: number; remaining: number; blocked: boolean; shortages: unknown[] }> = {}
  for (const t of tasks) {
    const job = jobById.get(String(t.jobId))
    if (!job) continue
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
    out[String(t._id)] = { maxUnits: a.maxUnits, remaining: a.remaining, blocked: a.maxUnits <= 0 && a.remaining > 0, shortages: a.shortages }
  }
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

router.get('/reopenable', requireAuth, async (req, res) => {
  const { orgId, uid } = res.locals
  const done = await Task.find({ orgId, assignedTo: uid, status: 'done' })
    .populate('jobId').sort({ completedAt: -1 })
  const out = []
  for (const t of done) {
    const job = t.jobId as unknown as { status?: string } | null
    if (!job) continue
    if (SIEVER_NON_RUN_STEPS.has(t.taskType)) continue   // only the Sieve Run is siever-reopenable
    const jobStatus = job.status ?? ''
    const inFlight = ['pending', 'in_progress'].includes(jobStatus)
    // On a finished job, keep the two last-stage steps visible in Completed for orientation: the
    // terminal Pack card AND the QC Gate (which runs after Pack marks the job completed — without this
    // it fell out of the section entirely). Neither is reopenable from here.
    const jobDone = ['completed', 'dispatched'].includes(jobStatus)
    const terminalCompleted = jobDone && (t.taskType === 'packer_box_and_carton' || t.taskType === 'qm_qc_gate_2')
    if (!inFlight && !terminalCompleted) continue
    // Keep every completed step of an in-flight job in the Completed section (orientation — the worker
    // sees what they've already done), even once its next step has begun. Only the ones whose downstream
    // hasn't started yet are actually reopenable; the rest (and the terminal pack step) show a disabled
    // Reopen button. Reopening after a dependent started would break the chain, so it's blocked.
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
    const gateErr = await skillGateError(res.locals.uid, task.get('taskType'), task.get('fillMethod'), task.get('fillMethodOverridden'))
    if (gateErr) return res.status(403).json({ error: gateErr })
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
    const gateErr = await skillGateError(res.locals.uid, task.get('taskType'), task.get('fillMethod'), task.get('fillMethodOverridden'))
    if (gateErr) return res.status(403).json({ error: gateErr })
    // #8a: ticking "Machine" on the Pack card's fill step needs the machine_fill capability. The card
    // itself is open to all packers; only the machine option is gated, re-checked here server-side.
    if (task.get('taskType') === 'packer_box_and_carton' && req.body?.completionData?.fillMethod === 'machine') {
      const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()
      if (!(((u?.skills as string[] | undefined) ?? []).includes('machine_fill'))) {
        return res.status(403).json({ error: 'machine_skill_required' })
      }
    }
    // Material capacity gate: a gated packing task with zero capacity and units still owed cannot be
    // completed (the "0 of N" block). Derived live from stock; a stocked task passes straight through.
    const taskType = task.get('taskType') as string
    let varianceCtx: { jobId: string; target: number; label: string } | null = null
    if (MATERIAL_GATED.has(taskType)) {
      const job = await ProductionJob.findById(task.get('jobId'))
      if (job) {
        const avail = await evaluateTask(res.locals.orgId, {
          _id: job._id, clientSku: job.get('clientSku'), targetUnits: job.get('targetUnits'),
          grainVariety: job.get('grainVariety'), packSizeGrams: job.get('packSizeGrams'),
          productionMode: job.get('productionMode'),
        }, taskType)
        varianceCtx = {
          jobId: String(job._id), target: Number(job.get('targetUnits')) || 0,
          label: (job.get('shortId') as string) || (job.get('clientSku') as string) || 'job',
        }
      }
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

// Per-run fill-method switch: the packer working an in-progress fill task flips machine↔manual.
// Warn-not-block — no skill gate; re-points the estimate to the new method's benchmark, marks the
// task overridden (which exempts it from the fill skill-gate), and alarms managers.
router.post('/:id/fill-method', requireAuth, async (req, res) => {
  const method = req.body?.fillMethod
  if (method !== 'machine' && method !== 'manual') return res.status(400).json({ error: 'bad_fill_method' })
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (task.get('taskType') !== 'packer_fill_pouches') return res.status(400).json({ error: 'not_a_fill_task' })
    if (task.get('status') !== 'in_progress') return res.status(409).json({ error: 'not_in_progress' })
    if (task.get('assignedTo') !== res.locals.uid) return res.status(403).json({ error: 'not_your_task' })
    const from = (task.get('fillMethod') as 'machine' | 'manual' | undefined) ?? 'manual'
    if (from === method) return res.json({ ok: true, unchanged: true })

    const overrides = await loadDurationOverrides(res.locals.orgId)
    const expectedMinutes = expectedMinutesFor('packer_fill_pouches', Number(task.get('volume')) || 0, overrides, method)
    const updated = await Task.findOneAndUpdate(
      { _id: task._id, orgId: res.locals.orgId, status: 'in_progress', assignedTo: res.locals.uid },
      { $set: { fillMethod: method, fillMethodOverridden: true, expectedMinutes } },
    )
    if (!updated) return res.status(409).json({ error: 'switch_failed' })

    const job = await ProductionJob.findById(task.get('jobId')).select('shortId')
    await emitFlag({
      orgId: res.locals.orgId, type: 'fill_method_switched', severity: 'warning', source: 'tasks',
      audience: ['plant_manager', 'ops_manager'],
      message: `${res.locals.displayName || 'A packer'} switched fill ${from} → ${method} on ${job?.get('shortId') ?? 'a job'}`,
      payload: { jobId: String(task.get('jobId')), taskId: String(task._id), from, to: method, by: res.locals.uid },
      createdBy: res.locals.uid,
    })
    res.json({ ok: true, fillMethod: method, expectedMinutes })
  } catch (err) {
    console.error('[fill-method switch]', err)
    res.status(400).json({ error: 'fill_method_switch_failed' })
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

export default router
