import { Router, type Request, type Response, type NextFunction } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { isTodoRole } from '../lib/todoRoles'
import Todo from '../models/Todo'
import User from '../models/User'
import { notifyAssignment, todoDigestSweep, todoDigestSweepAllOrgs } from '../services/todoNotify'

const router = Router()
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

// The cron caller hitting /sweep carries no user token at all (Cloud Scheduler POSTs x-cron-secret,
// same shape as routes/reminders.ts), so it must bypass BOTH requireAuth and the role gate below —
// checked once here, ahead of both, rather than duplicated in each. The /sweep handler itself still
// re-checks manager role for the non-cron (authed) case, so an authed-but-wrong-role caller is still 403'd.
function isCronSweepCall(req: Request): boolean {
  return req.path === '/sweep' && !!process.env.CRON_SECRET && req.headers['x-cron-secret'] === process.env.CRON_SECRET
}

// Every to-do route is behind auth + the seven-role gate (except the cron /sweep bypass above).
function requireTodoRole(req: Request, res: Response, next: NextFunction) {
  if (!isTodoRole(res.locals.roles as string[])) return res.status(403).json({ error: 'todo_forbidden' })
  next()
}
router.use((req, res, next) => {
  if (isCronSweepCall(req)) return next()
  requireAuth(req, res, next)
}, (req, res, next) => {
  if (isCronSweepCall(req)) return next()
  requireTodoRole(req, res, next)
})

// Validate that a uid belongs to an active org user with a TODO_ROLES role
async function validateAssignee(orgId: string, assignedTo: string): Promise<boolean> {
  const u = await User.findOne({ orgId, firebaseUid: assignedTo, isActive: true }).select('roles').lean() as any
  return !!u && isTodoRole(u.roles ?? [])
}

// Permission predicates for edit/delete on a loaded doc
function canEdit(res: Response, doc: any): boolean {
  if (doc.scope === 'personal') return doc.createdBy === res.locals.uid
  return true // shared: any TODO_ROLES user may edit/complete (gate already applied)
}

function canDelete(res: Response, doc: any): boolean {
  if (doc.scope === 'personal') return doc.createdBy === res.locals.uid
  if (doc.createdBy === res.locals.uid) return true
  // A manager may delete a shared to-do for oversight — but the ASSIGNEE must NOT delete a task
  // assigned to them (they complete it; the creator or another manager removes it). So being the
  // assignee never grants delete on its own, even for a manager.
  const isManager = hasRole(res, 'plant_manager') || hasRole(res, 'ops_manager')
  return isManager && String(doc.assignedTo ?? '') !== res.locals.uid
}

router.get('/', async (req, res) => {
  try {
    const orgId = res.locals.orgId as string
    const uid = res.locals.uid as string
    const view = req.query.view === 'all' ? 'all' : 'mine'

    const conditions: Record<string, any>[] = [{ orgId }]

    // view filtering
    if (view === 'mine') {
      conditions.push({
        $or: [
          { scope: 'personal', createdBy: uid },
          { scope: 'shared', assignedTo: uid },
        ],
      })
    } else {
      conditions.push({ scope: 'shared' })
      if (typeof req.query.assignee === 'string') conditions.push({ assignedTo: req.query.assignee })
    }

    // status filter
    const statuses = typeof req.query.status === 'string'
      ? req.query.status.split(',').filter(s => ['not_started', 'in_progress', 'completed'].includes(s))
      : []
    if (statuses.length) conditions.push({ status: { $in: statuses } })

    // due-date range (from → to)
    const from = req.query.from ? new Date(String(req.query.from)) : null
    const to = req.query.to ? new Date(String(req.query.to)) : null
    if (from || to) {
      const dateFilter: Record<string, any> = {}
      if (from) dateFilter.$gte = from
      if (to) dateFilter.$lte = to
      conditions.push({ dueDate: dateFilter })
    }

    // keyword search over title + notes + assignee name
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const rx = new RegExp(req.query.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      const matchedUsers = await User.find({ orgId, displayName: rx }).select('firebaseUid').lean()
      const uids = matchedUsers.map((u: any) => u.firebaseUid)
      conditions.push({
        $or: [{ title: rx }, { notes: rx }, ...(uids.length ? [{ assignedTo: { $in: uids } }] : [])],
      })
    }

    // default bound: open items + completed within last 30 days (only when no explicit status/range)
    if (!statuses.length && !from && !to) {
      const cutoff = new Date(Date.now() - THIRTY_DAYS_MS)
      conditions.push({ $or: [{ status: { $ne: 'completed' } }, { completedAt: { $gte: cutoff } }] })
    }

    const filter = conditions.length === 1 ? conditions[0] : { $and: conditions }
    const docs = await Todo.find(filter).sort({ createdAt: -1 }).limit(200).lean()
    res.json(docs)
  } catch (e) {
    console.error('[todo list]', e)
    res.status(500).json({ error: 'todo_list_failed' })
  }
})

router.post('/', async (req, res) => {
  try {
    const b = req.body ?? {}
    if (!b.title || (b.scope !== 'personal' && b.scope !== 'shared')) {
      return res.status(400).json({ error: 'todo_create_failed' })
    }
    const assignedTo = b.scope === 'shared' && typeof b.assignedTo === 'string' ? b.assignedTo : undefined
    if (assignedTo && !(await validateAssignee(res.locals.orgId, assignedTo))) {
      return res.status(400).json({ error: 'todo_invalid_assignee' })
    }
    const doc = await Todo.create({
      orgId: res.locals.orgId,
      createdBy: res.locals.uid,
      scope: b.scope,
      title: String(b.title),
      notes: typeof b.notes === 'string' ? b.notes : '',
      priority: ['low', 'medium', 'high'].includes(b.priority) ? b.priority : 'medium',
      dueDate: b.dueDate ? new Date(b.dueDate) : undefined,
      assignedTo,
      // status/completedAt/completedBy are NEVER accepted on create.
    })
    if (doc.scope === 'shared' && doc.assignedTo) {
      notifyAssignment(res.locals.orgId, doc, res.locals.uid).catch(e => console.error('[todo assign notify]', e))
    }
    res.json(doc)
  } catch (e) {
    console.error('[todo create]', e)
    res.status(500).json({ error: 'todo_create_failed' })
  }
})

router.patch('/:id', async (req, res) => {
  try {
    const doc = await Todo.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!doc) return res.status(404).json({ error: 'todo_not_found' })
    if (!canEdit(res, doc)) return res.status(403).json({ error: 'todo_forbidden' })
    const b = req.body ?? {}
    const prevAssignee = doc.assignedTo

    if (typeof b.title === 'string') doc.title = b.title
    if (typeof b.notes === 'string') doc.notes = b.notes
    if (['low', 'medium', 'high'].includes(b.priority)) doc.priority = b.priority
    if ('dueDate' in b) doc.dueDate = b.dueDate ? new Date(b.dueDate) : undefined

    if ('assignedTo' in b) {
      if (doc.scope !== 'shared') return res.status(400).json({ error: 'todo_invalid_assignee' })
      if (b.assignedTo) {
        if (!(await validateAssignee(res.locals.orgId, b.assignedTo))) {
          return res.status(400).json({ error: 'todo_invalid_assignee' })
        }
        doc.assignedTo = b.assignedTo
      } else { doc.assignedTo = undefined }
    }

    if (['not_started', 'in_progress', 'completed'].includes(b.status) && b.status !== doc.status) {
      doc.status = b.status
      if (b.status === 'completed') { doc.completedAt = new Date(); doc.completedBy = res.locals.uid }
      else { doc.completedAt = undefined; doc.completedBy = undefined }
    }
    await doc.save()
    if (doc.assignedTo && doc.assignedTo !== prevAssignee) {
      notifyAssignment(res.locals.orgId, doc, res.locals.uid).catch(e => console.error('[todo assign notify]', e))
    }
    res.json(doc)
  } catch (e) {
    console.error('[todo patch]', e)
    res.status(500).json({ error: 'todo_update_failed' })
  }
})

router.delete('/:id', async (req, res) => {
  try {
    const doc = await Todo.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!doc) return res.status(404).json({ error: 'todo_not_found' })
    if (!canDelete(res, doc)) return res.status(403).json({ error: 'todo_forbidden' })
    await doc.deleteOne()
    res.json({ ok: true })
  } catch (e) {
    console.error('[todo delete]', e)
    res.status(500).json({ error: 'todo_delete_failed' })
  }
})

// Daily digest sweep. Two callers, same shape as routes/reminders.ts:
//   1. Cron (Cloud Scheduler POSTs x-cron-secret) → every org. Already bypassed requireAuth +
//      requireTodoRole above via isCronSweepCall, so req.locals is NOT populated for this caller.
//   2. A manager (plant_manager/ops_manager) with a valid token → their own org, on demand.
router.post('/sweep', async (req, res) => {
  if (isCronSweepCall(req)) {
    try {
      res.json({ results: await todoDigestSweepAllOrgs() })
    } catch (e) {
      console.error('[todo sweep]', e)
      res.status(500).json({ error: 'todo_sweep_failed' })
    }
    return
  }
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    return res.status(403).json({ error: 'todo_forbidden' })
  }
  try {
    res.json(await todoDigestSweep(res.locals.orgId))
  } catch (e) {
    console.error('[todo sweep]', e)
    res.status(500).json({ error: 'todo_sweep_failed' })
  }
})

export default router
