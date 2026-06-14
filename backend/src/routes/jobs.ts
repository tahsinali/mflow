import { Router } from 'express'
import ProductionJob from '../models/ProductionJob'
import { createTasksForJob } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

router.post('/', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager'].includes(res.locals.role)) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  try {
    const job = await ProductionJob.create({
      ...req.body,
      orgId: res.locals.orgId,
      createdBy: res.locals.uid,
    })
    await createTasksForJob(job._id.toString(), res.locals.orgId, job.productCategory)
    res.json(job)
  } catch (err: any) {
    console.error('[jobs POST]', err)
    res.status(400).json({ error: 'job_create_failed' })
  }
})

router.get('/', requireAuth, async (req, res) => {
  const jobs = await ProductionJob.find({ orgId: res.locals.orgId })
    .sort({ priority: 1, deliveryDeadline: 1 })
    .limit(50)
  res.json(jobs)
})

router.get('/:id', requireAuth, async (req, res) => {
  const job = await ProductionJob.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!job) return res.status(404).json({ error: 'Not found' })
  res.json(job)
})

export default router
