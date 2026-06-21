import { Router } from 'express'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { startTask, completeTask, reopenTask, completeMergedRun, reopenMergedRun } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

// Dispatch is claimable by either packer or dispatcher (the packing team also dispatches).
const DISPATCH_ROLES = ['packer', 'dispatcher']

// Attach each populated job's curated SKU short label (ClientSkuMapping.shortLabel, keyed by
// clientSku) so task cards can show a concise name instead of the long `product` string.
// Read-time join (not denormalized) so admin edits to a short label reflect immediately.
export async function withSkuShortLabel(orgId: string, tasks: any[]): Promise<any[]> {
  const skus = [...new Set(tasks.map(t => t.jobId?.clientSku).filter(Boolean))]
  if (!skus.length) return tasks.map(t => t.toObject())
  const maps = await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel')
  const bySku = new Map<string, string>()
  for (const m of maps) { const s = m.get('shortLabel'); if (s) bySku.set(m.get('clientSku'), s) }
  return tasks.map(t => {
    const o = t.toObject()
    if (o.jobId?.clientSku && bySku.has(o.jobId.clientSku)) o.jobId.skuShortLabel = bySku.get(o.jobId.clientSku)
    return o
  })
}
export function canDoTask(roles: string[], task: { roleRequired: string; taskType: string }): boolean {
  if (roles.includes(task.roleRequired)) return true
  if (task.taskType === 'dispatcher_dispatch' && roles.some(r => DISPATCH_ROLES.includes(r))) return true
  return false
}

// My tasks — ready and in-progress tasks for my roles (+ dispatch for packer/dispatcher)
router.get('/my', requireAuth, async (req, res) => {
  const roles = res.locals.roles as string[]
  const canDispatch = roles.some(r => DISPATCH_ROLES.includes(r))
  const roleFilter = canDispatch
    ? { $or: [{ roleRequired: { $in: roles } }, { taskType: 'dispatcher_dispatch' }] }
    : { roleRequired: { $in: roles } }
  const tasks = await Task.find({
    orgId: res.locals.orgId,
    status: { $in: ['ready', 'in_progress'] },
    ...roleFilter,
  } as any).populate('jobId').sort({ sequence: 1 })
  res.json(await withSkuShortLabel(res.locals.orgId, tasks))
})

// Jobs where my role has upcoming (locked) work but nothing actionable yet —
// surfaces "Waiting for <role>" instead of an empty queue. Workflow is linear by
// sequence, so the lowest-sequence ready/in_progress task is who we're waiting on.
router.get('/waiting', requireAuth, async (req, res) => {
  const { orgId } = res.locals
  const mine = await Task.find({
    orgId,
    roleRequired: { $in: res.locals.roles },
    status: { $in: ['locked', 'ready', 'in_progress'] },
  } as any).select('jobId status')

  const actionable = new Set<string>()
  const blocked = new Set<string>()
  for (const t of mine) {
    const jid = String(t.jobId)
    if (t.status === 'ready' || t.status === 'in_progress') actionable.add(jid)
    else blocked.add(jid)
  }
  const waitingJobIds = [...blocked].filter(jid => !actionable.has(jid))

  const out = []
  for (const jid of waitingJobIds) {
    const job = await ProductionJob.findOne({
      _id: jid,
      orgId,
      status: { $in: ['pending', 'in_progress', 'qc_hold'] },
    }).select('product status')
    if (!job) continue
    // The next pending step — lowest-sequence not-done task (incl. still-locked ones), so we can
    // always name the team we're waiting on (role as proxy) instead of falling back to "another team".
    const front = await Task.findOne({
      orgId,
      jobId: jid,
      status: { $nin: ['done', 'expired'] },
    }).sort({ sequence: 1 }).select('roleRequired taskType')
    out.push({
      jobId: jid,
      product: job.get('product'),
      jobStatus: job.get('status'),
      waitingForRole: front?.roleRequired ?? null,
      waitingForTask: front?.taskType ?? null,
    })
  }
  res.json(out)
})

// My completed tasks that can still be reopened (no dependent has started)
router.get('/reopenable', requireAuth, async (req, res) => {
  const { orgId, uid } = res.locals
  const done = await Task.find({ orgId, assignedTo: uid, status: 'done' })
    .populate('jobId').sort({ completedAt: -1 })
  const out = []
  for (const t of done) {
    const job = t.jobId as unknown as { status?: string } | null
    if (!job || !['pending', 'in_progress'].includes(job.status ?? '')) continue
    const started = await Task.exists({
      jobId: t.jobId, dependsOn: t._id, status: { $in: ['in_progress', 'done'] },
    })
    if (!started) out.push(t)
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
    const { completedRole, nextRoles } = await completeTask(req.params.id as string, req.body.completionData || {}, res.locals.uid, res.locals.displayName || '')
    res.json({ ok: true, completedRole, nextRoles })
  } catch (err: any) {
    console.error('[task complete]', err)
    res.status(400).json({ error: 'task_complete_failed' })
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
