import { Router } from 'express'
import mongoose from 'mongoose'
import SubLot from '../models/SubLot'
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
const QUALITIES = ['normal', 'coarse', 'fine']

function validate(body: unknown): { kg: number; quality: 'normal' | 'coarse' | 'fine'; notes: string } | null {
  const b = (body ?? {}) as Record<string, unknown>
  const kg = Number(b.kg)
  const quality = String(b.quality)
  const notes = typeof b.notes === 'string' ? b.notes.trim() : ''
  if (!Number.isFinite(kg) || kg <= 0) return null
  if (!QUALITIES.includes(quality)) return null
  return { kg, quality: quality as 'normal' | 'coarse' | 'fine', notes }
}

// List sub-lots for a job
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  if (!jobId) return res.status(400).json({ error: 'missing_jobId' })
  const lots = await SubLot.find({ orgId: res.locals.orgId, jobId }).sort({ index: 1 })
  res.json(lots)
})

// Create a sub-lot (packer for blend jobs, siever for milled jobs)
router.post('/', requireAuth, async (req, res) => {
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const jobId = new mongoose.Types.ObjectId(String(req.body?.jobId))
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const cfg = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: job.grainVariety }).select('productType').lean()
    // Role must match the task that logs these sub-lots in workflows/flour.ts: blend → packer
    // (blender_blend_mix, packing stage), milled → siever (siever_sieve_run).
    const requiredRole = cfg?.productType === 'blend' ? 'packer' : 'siever'
    if (!hasRole(res, requiredRole)) return res.status(403).json({ error: 'forbidden' })
    const count = await SubLot.countDocuments({ orgId: res.locals.orgId, jobId: job._id })
    const lot = await SubLot.create({
      orgId: res.locals.orgId, jobId: job._id, index: count + 1,
      kg: fields.kg, quality: fields.quality, notes: fields.notes,
      status: 'pending', createdBy: res.locals.uid,
    })
    res.json(lot)
  } catch (err) {
    console.error('[sublot create]', err)
    res.status(400).json({ error: 'sublot_create_failed' })
  }
})

// Edit a pending sub-lot (packer for blend jobs, siever for milled jobs)
router.patch('/:id', requireAuth, async (req, res) => {
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const subLot = await SubLot.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!subLot) return res.status(404).json({ error: 'not_found_or_locked' })
    const job = await ProductionJob.findOne({ _id: subLot.jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const cfg = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: job.grainVariety }).select('productType').lean()
    // Role must match the task that logs these sub-lots in workflows/flour.ts: blend → packer
    // (blender_blend_mix, packing stage), milled → siever (siever_sieve_run).
    const requiredRole = cfg?.productType === 'blend' ? 'packer' : 'siever'
    if (!hasRole(res, requiredRole)) return res.status(403).json({ error: 'forbidden' })
    if (subLot.status !== 'pending') return res.status(404).json({ error: 'not_found_or_locked' })
    const updated = await SubLot.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'pending' },
      { $set: { kg: fields.kg, quality: fields.quality, notes: fields.notes } },
      { new: true }
    )
    if (!updated) return res.status(404).json({ error: 'not_found_or_locked' })
    res.json(updated)
  } catch (err) {
    console.error('[sublot update]', err)
    res.status(400).json({ error: 'sublot_update_failed' })
  }
})

// Delete a pending sub-lot (packer for blend jobs, siever for milled jobs)
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const subLot = await SubLot.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!subLot) return res.status(404).json({ error: 'not_found_or_locked' })
    const job = await ProductionJob.findOne({ _id: subLot.jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const cfg = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: job.grainVariety }).select('productType').lean()
    // Role must match the task that logs these sub-lots in workflows/flour.ts: blend → packer
    // (blender_blend_mix, packing stage), milled → siever (siever_sieve_run).
    const requiredRole = cfg?.productType === 'blend' ? 'packer' : 'siever'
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
