import { Router } from 'express'
import mongoose from 'mongoose'
import SubLot from '../models/SubLot'
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import Task from '../models/Task'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeExpiry } from '../services/expiry'

const router = Router()
const QUALITIES = ['normal', 'coarse', 'fine']

// The tasks that actually produce a job's sub-lots. The role allowed to log them is THIS task's
// roleRequired — siever for siever_sieve_run (milled), packer for blender_blend_mix (blend).
const PRODUCING_TASK_TYPES = ['siever_sieve_run', 'blender_blend_mix']

// Who may write this job's sub-lots. Read the role from the job's own producing task rather than
// re-deriving it from ProductConfig.productType, because a product's type can change AFTER a job's
// tasks are created. (Real case: 2xProteinAtta flipped milled→blend, leaving parent job 2X-1 with a
// siever_sieve_run task while the config now reads blend — deriving from productType then demands
// packer/miller and 403s the siever who owns the sieve run.) Fall back to productType only when the
// job has no producing task yet (e.g. freshly seeded jobs).
async function requiredRoleForJob(orgId: string, jobId: mongoose.Types.ObjectId, grainVariety: string | undefined): Promise<string> {
  const task = await Task.findOne({ orgId, jobId, taskType: { $in: PRODUCING_TASK_TYPES } })
    .select('roleRequired').lean()
  if (task?.roleRequired) return String(task.roleRequired)
  const cfg = await ProductConfig.findOne({ orgId, productKey: grainVariety }).select('productType').lean()
  return cfg?.productType === 'blend' ? 'packer' : 'siever'
}

function validate(body: unknown): { kg: number; quality: 'normal' | 'coarse' | 'fine'; notes: string; chokerKg: number } | null {
  const b = (body ?? {}) as Record<string, unknown>
  const kg = Number(b.kg)
  const quality = String(b.quality)
  const notes = typeof b.notes === 'string' ? b.notes.trim() : ''
  const chokerKg = b.chokerKg === undefined || b.chokerKg === '' ? 0 : Number(b.chokerKg)
  if (!Number.isFinite(kg) || kg <= 0) return null
  if (!QUALITIES.includes(quality)) return null
  if (!Number.isFinite(chokerKg) || chokerKg < 0) return null
  return { kg, quality: quality as 'normal' | 'coarse' | 'fine', notes, chokerKg }
}

// List sub-lots for a job
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  if (!jobId) return res.status(400).json({ error: 'missing_jobId' })
  const lots = await SubLot.find({ orgId: res.locals.orgId, jobId }).sort({ index: 1 })
  res.json(lots)
})

// Create a sub-lot (role gated by the job's producing task: siever for sieve runs, packer for blend mix)
router.post('/', requireAuth, async (req, res) => {
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const jobId = new mongoose.Types.ObjectId(String(req.body?.jobId))
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const requiredRole = await requiredRoleForJob(res.locals.orgId, job._id, job.grainVariety ?? undefined)
    if (!hasRole(res, requiredRole)) return res.status(403).json({ error: 'forbidden' })
    const count = await SubLot.countDocuments({ orgId: res.locals.orgId, jobId: job._id })
    // Best-before = now + the variety's configured intermediate-flour shelf life (createdAt == now at insert).
    // Unset when the variety has no shelfLifeDays configured.
    const cfg = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: job.grainVariety ?? undefined })
      .select('shelfLifeDays').lean()
    const expiresAt = computeExpiry({ from: new Date(), shelfLifeDays: (cfg as any)?.shelfLifeDays })
    const lot = await SubLot.create({
      orgId: res.locals.orgId, jobId: job._id, index: count + 1,
      kg: fields.kg, quality: fields.quality, notes: fields.notes, chokerKg: fields.chokerKg,
      status: 'pending', expiresAt, createdBy: res.locals.uid,
    })
    res.json(lot)
  } catch (err) {
    console.error('[sublot create]', err)
    res.status(400).json({ error: 'sublot_create_failed' })
  }
})

// Edit a pending sub-lot (role gated by the job's producing task: siever for sieve runs, packer for blend mix)
router.patch('/:id', requireAuth, async (req, res) => {
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const subLot = await SubLot.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!subLot) return res.status(404).json({ error: 'not_found_or_locked' })
    const job = await ProductionJob.findOne({ _id: subLot.jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const requiredRole = await requiredRoleForJob(res.locals.orgId, job._id, job.grainVariety ?? undefined)
    if (!hasRole(res, requiredRole)) return res.status(403).json({ error: 'forbidden' })
    if (subLot.status !== 'pending') return res.status(404).json({ error: 'not_found_or_locked' })
    const updated = await SubLot.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'pending' },
      { $set: { kg: fields.kg, quality: fields.quality, notes: fields.notes, chokerKg: fields.chokerKg } },
      { new: true }
    )
    if (!updated) return res.status(404).json({ error: 'not_found_or_locked' })
    res.json(updated)
  } catch (err) {
    console.error('[sublot update]', err)
    res.status(400).json({ error: 'sublot_update_failed' })
  }
})

// Delete a pending sub-lot (role gated by the job's producing task: siever for sieve runs, packer for blend mix)
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const subLot = await SubLot.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!subLot) return res.status(404).json({ error: 'not_found_or_locked' })
    const job = await ProductionJob.findOne({ _id: subLot.jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const requiredRole = await requiredRoleForJob(res.locals.orgId, job._id, job.grainVariety ?? undefined)
    if (!hasRole(res, requiredRole)) return res.status(403).json({ error: 'forbidden' })
    if (subLot.status !== 'pending') return res.status(404).json({ error: 'not_found_or_locked' })
    const deleted = await SubLot.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId, status: 'pending' })
    if (!deleted) return res.status(404).json({ error: 'not_found_or_locked' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[sublot delete]', err)
    res.status(400).json({ error: 'sublot_delete_failed' })
  }
})

export default router
