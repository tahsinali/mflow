import { Router } from 'express'
import MillRun from '../models/MillRun'
import Equipment from '../models/Equipment'
import ProductionJob from '../models/ProductionJob'
import { requireAuth } from '../middleware/auth'

const router = Router()

// A machine is "busy" if it has a mill-run in any non-done state, in any job.
const BUSY_STATES = ['pre_clean', 'setup', 'trial', 'running', 'cooling', 'stopped', 'post_clean'] as const
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const FINENESS = ['normal', 'fine', 'coarse']

async function ownJob(orgId: string, jobId: unknown) {
  if (!jobId) return null
  return ProductionJob.findOne({ _id: jobId as string, orgId })
}

// Free stone mills for the pool picker
router.get('/equipment/available', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  const busy = await MillRun.find({ orgId, status: { $in: [...BUSY_STATES] } }).distinct('equipmentId')
  const mills = await Equipment.find({
    orgId, type: 'stone_mill', isActive: true, _id: { $nin: busy },
  }).sort({ machineNumber: 1 })
  res.json(mills)
})

// List a job's mill-runs
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  if (!jobId) return res.status(400).json({ error: 'missing_jobId' })
  const runs = await MillRun.find({ orgId: res.locals.orgId, jobId }).sort({ createdAt: 1 })
  res.json(runs)
})

// Pull a machine into a job (miller only)
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId as string
    const job = await ownJob(orgId, req.body?.jobId)
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const equipment = await Equipment.findOne({ _id: req.body?.equipmentId, orgId, type: 'stone_mill', isActive: true })
    if (!equipment) return res.status(404).json({ error: 'equipment_not_found' })
    const busy = await MillRun.findOne({ orgId, equipmentId: equipment._id, status: { $in: [...BUSY_STATES] } })
    if (busy) return res.status(409).json({ error: 'equipment_busy' })
    const run = await MillRun.create({
      orgId, jobId: job._id, equipmentId: equipment._id,
      millNumber: equipment.get('machineNumber') ?? undefined, status: 'pre_clean', createdBy: res.locals.uid,
    })
    res.json(run)
  } catch (err) {
    console.error('[millrun create]', err)
    res.status(400).json({ error: 'millrun_create_failed' })
  }
})

export default router
