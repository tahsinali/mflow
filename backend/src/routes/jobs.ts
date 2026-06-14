import { Router } from 'express'
import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import { createTasksForJob } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

router.post('/', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager'].includes(res.locals.role)) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  try {
    interface JobCreateBody {
      product?: string
      productCategory?: 'flour' | 'spice' | 'mix'
      qty?: number
      unit?: string
      priority?: 'urgent' | 'normal' | 'low'
      deliveryDeadline?: string
      plannedDate?: string
      plannedEquipmentId?: string
      clientName?: string
      poNumber?: string
      grainVariety?: string
    }

    const {
      product,
      productCategory,
      qty,
      unit,
      priority,
      deliveryDeadline,
      plannedDate,
      plannedEquipmentId,
      clientName,
      poNumber,
      grainVariety,
    } = req.body as JobCreateBody

    // Validate plannedEquipmentId belongs to this org if provided
    if (plannedEquipmentId) {
      if (!mongoose.isValidObjectId(plannedEquipmentId)) {
        return res.status(400).json({ error: 'Invalid plannedEquipmentId' })
      }
      const equip = await Equipment.findOne({ _id: plannedEquipmentId, orgId: res.locals.orgId })
      if (!equip) return res.status(400).json({ error: 'Equipment not found' })
    }

    const org = await Organization.findOne({ slug: res.locals.orgId })
    const isTest = (org?.settings?.mode ?? 'pilot') === 'pilot'

    const job = await ProductionJob.create({
      product,
      productCategory,
      qty,
      unit,
      priority,
      deliveryDeadline,
      plannedDate,
      plannedEquipmentId: plannedEquipmentId || undefined,
      clientName,
      poNumber,
      grainVariety,
      orgId: res.locals.orgId,
      createdBy: res.locals.uid,
      isTest,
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
