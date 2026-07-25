import { Router, type Request, type Response, type NextFunction } from 'express'
import { requireAuth } from '../middleware/auth'
import { isTodoRole } from '../lib/todoRoles'
import Todo from '../models/Todo'

const router = Router()

// Every to-do route is behind auth + the seven-role gate.
function requireTodoRole(req: Request, res: Response, next: NextFunction) {
  if (!isTodoRole(res.locals.roles as string[])) return res.status(403).json({ error: 'todo_forbidden' })
  next()
}
router.use(requireAuth, requireTodoRole)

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
