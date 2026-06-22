import { Router } from 'express'
import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { createTasksForJob } from '../services/taskEngine'
import { assignShortId } from '../services/shortId'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()

router.post('/', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager'].some(r => hasRole(res, r))) {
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
      outsourced?: boolean
      productionMode?: 'in_house' | 'outsourced' | 'repack'
      packSizeGrams?: number
      targetUnits?: number
      packForm?: 'pouch' | 'jar'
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
      outsourced,
      productionMode,
      packSizeGrams,
      targetUnits,
      packForm,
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

    // Resolve production mode: explicit productionMode wins; else the legacy outsourced boolean;
    // else default by category (spice → repack (bulk spice repacked in-house), flour/mix → in-house).
    const resolvedMode: 'in_house' | 'outsourced' | 'repack' =
      productionMode
      ?? (outsourced === true ? 'outsourced' : outsourced === false ? 'in_house'
          : productCategory === 'spice' ? 'repack' : 'in_house')

    const shortId = await assignShortId(res.locals.orgId, grainVariety)
    const job = await ProductionJob.create({
      shortId,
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
      packSizeGrams,
      targetUnits,
      packForm,
      productionMode: resolvedMode,
      outsourced: resolvedMode === 'outsourced', // back-compat mirror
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

// List jobs for the org (managers); optional ?status=
router.get('/', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager', 'quality_manager'].some(r => hasRole(res, r))) {
    return res.status(403).json({ error: 'forbidden' })
  }
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (req.query.status) filter.status = req.query.status
  const jobs = await ProductionJob.find(filter).sort({ createdAt: -1 }).limit(100)
  res.json(jobs)
})

router.get('/:id', requireAuth, async (req, res) => {
  const job = await ProductionJob.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!job) return res.status(404).json({ error: 'Not found' })
  res.json(job)
})

// Close a held job (plant_manager only)
router.post('/:id/close', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const reason = String(req.body?.reason ?? '').trim()
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  try {
    const job = await ProductionJob.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'qc_hold' },
      { $set: { status: 'cancelled', closedReason: reason, closedBy: res.locals.uid, closedAt: new Date() } }
    )
    if (!job) return res.status(404).json({ error: 'job_not_held' })
    await ConfigAuditLog.create({
      orgId: res.locals.orgId, scope: 'job', key: String(job._id), param: 'status',
      oldValue: 'qc_hold', newValue: 'cancelled', changedBy: res.locals.displayName || res.locals.uid, reason,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[job close]', err)
    res.status(400).json({ error: 'job_close_failed' })
  }
})

export default router
