import { Router } from 'express'
import Task from '../models/Task'
import { startTask, completeTask } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

// My tasks — ready and in-progress tasks for my role
router.get('/my', requireAuth, async (req, res) => {
  const tasks = await Task.find({
    orgId: res.locals.orgId,
    roleRequired: res.locals.role,
    status: { $in: ['ready', 'in_progress'] },
  }).populate('jobId').sort({ sequence: 1 })
  res.json(tasks)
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
    if (task.roleRequired !== res.locals.role) return res.status(403).json({ error: 'Role mismatch' })
    await startTask(req.params.id as string, res.locals.uid, res.locals.displayName || '', res.locals.orgId, res.locals.role)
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
    if (task.roleRequired !== res.locals.role) return res.status(403).json({ error: 'Role mismatch' })
    await completeTask(req.params.id as string, req.body.completionData || {}, res.locals.uid, res.locals.displayName || '')
    res.json({ ok: true })
  } catch (err: any) {
    console.error('[task complete]', err)
    res.status(400).json({ error: 'task_complete_failed' })
  }
})

export default router
