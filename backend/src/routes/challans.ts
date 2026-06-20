import { Router } from 'express'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
const DISPATCH_ROLES = ['packer', 'dispatcher']
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const canDispatch = (res: any) => DISPATCH_ROLES.some(r => hasRole(res, r))
const canManage = (res: any) => MANAGER_ROLES.some(r => hasRole(res, r))

// Packed jobs not yet fully dispatched — candidates for a new challan. Single-client filter optional.
router.get('/eligible', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const jobs = await ProductionJob.find(filter)
    .select('shortId clientName clientGstin clientSku product batchCode packSizeGrams packedUnits cartonCount packedTotalKg targetUnits unitSellPrice hsn gstRate coo dispatchState')
    .sort({ deliveryDeadline: 1 }).limit(500)
  res.json(jobs)
})

// Create a draft challan from a set of same-client jobs (one line per job; price/tax carried from job).
router.post('/', requireAuth, async (req, res) => {
  if (!canDispatch(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const jobIds: string[] = Array.isArray(req.body?.jobIds) ? req.body.jobIds.map(String) : []
  if (jobIds.length === 0) return res.status(400).json({ error: 'no_jobs' })
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId })
  if (jobs.length !== jobIds.length) return res.status(400).json({ error: 'job_not_found' })
  const clients = new Set(jobs.map(j => j.get('clientGstin')))
  if (clients.size > 1) return res.status(400).json({ error: 'mixed_client' })
  const lines = jobs.map(j => ({
    jobId: j._id, clientSku: j.get('clientSku'), productLabel: j.get('product'),
    batchCode: j.get('batchCode'), packSizeGrams: j.get('packSizeGrams'),
    dispatchedUnits: j.get('packedUnits') ?? 0, dispatchedCartons: j.get('cartonCount'),
    dispatchedWeightKg: j.get('packedTotalKg'),
    // Price/tax carried from the PO via the job (Task 1.1); editable inline for PO-less jobs.
    unitSellPrice: j.get('unitSellPrice'), hsn: j.get('hsn'),
    gstRate: j.get('gstRate'), coo: j.get('coo') ?? 'India',
  }))
  try {
    const c = await Challan.create({
      orgId, clientGstin: String(jobs[0].get('clientGstin') ?? ''), clientName: jobs[0].get('clientName'),
      lines, createdBy: res.locals.uid, isTest: jobs[0].get('isTest') ?? true,
    })
    res.json(c)
  } catch (err) {
    console.error('[challan create]', err)
    res.status(400).json({ error: 'challan_create_failed' })
  }
})

// List challans (most recent first).
router.get('/', requireAuth, async (_req, res) => {
  if (!canDispatch(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const items = await Challan.find({ orgId: res.locals.orgId }).sort({ updatedAt: -1 }).limit(200)
  res.json(items)
})

// One challan.
router.get('/:id', requireAuth, async (req, res) => {
  if (!canDispatch(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  res.json(c)
})

export default router
