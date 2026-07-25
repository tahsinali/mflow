import { Router, type Request, type Response, type NextFunction } from 'express'
import { requireAuth } from '../middleware/auth'
import { isTodoRole } from '../lib/todoRoles'
import Todo from '../models/Todo'
import User from '../models/User'

const router = Router()
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

// Every to-do route is behind auth + the seven-role gate.
function requireTodoRole(req: Request, res: Response, next: NextFunction) {
  if (!isTodoRole(res.locals.roles as string[])) return res.status(403).json({ error: 'todo_forbidden' })
  next()
}
router.use(requireAuth, requireTodoRole)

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
    const doc = await Todo.create({
      orgId: res.locals.orgId,
      createdBy: res.locals.uid,
      scope: b.scope,
      title: String(b.title),
      notes: typeof b.notes === 'string' ? b.notes : '',
      priority: ['low', 'medium', 'high'].includes(b.priority) ? b.priority : 'medium',
      dueDate: b.dueDate ? new Date(b.dueDate) : undefined,
      assignedTo: b.scope === 'shared' && typeof b.assignedTo === 'string' ? b.assignedTo : undefined,
      // status/completedAt/completedBy are NEVER accepted on create.
    })
    res.json(doc)
  } catch (e) {
    console.error('[todo create]', e)
    res.status(500).json({ error: 'todo_create_failed' })
  }
})

export default router
