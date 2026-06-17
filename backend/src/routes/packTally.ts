import { Router } from 'express'
import mongoose from 'mongoose'
import PackTally from '../models/PackTally'
import ProductionJob from '../models/ProductionJob'
import MaterialLedger from '../models/MaterialLedger'
import { requireAuth } from '../middleware/auth'
import { consumptionDeltas } from '../services/materials'

const router = Router()

// The poolable packing tasks that accept incremental count entries.
const PACK_TASK_TYPES = [
  'packer_code_all_pouches',
  'packer_fill_pouches',
  'packer_seal_pouches',
  'packer_box_and_carton',
]

interface Fields {
  taskType: string
  count: number
  loggedByName: string
  cartons?: number
  unitsPerCarton?: number
}

function validate(body: unknown): Fields | null {
  const b = (body ?? {}) as Record<string, unknown>
  const taskType = String(b.taskType)
  const count = Number(b.count)
  if (!PACK_TASK_TYPES.includes(taskType)) return null
  if (!Number.isFinite(count) || count <= 0) return null
  const loggedByName = typeof b.loggedByName === 'string' ? b.loggedByName.trim() : ''
  const fields: Fields = { taskType, count, loggedByName }
  if (taskType === 'packer_box_and_carton') {
    const cartons = Number(b.cartons)
    const unitsPerCarton = Number(b.unitsPerCarton)
    if (Number.isFinite(cartons) && cartons > 0) fields.cartons = cartons
    if (Number.isFinite(unitsPerCarton) && unitsPerCarton > 0) fields.unitsPerCarton = unitsPerCarton
  }
  return fields
}

// List tally entries for a job + packing task
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  const taskType = req.query.taskType as string
  if (!jobId || !PACK_TASK_TYPES.includes(taskType)) return res.status(400).json({ error: 'missing_params' })
  const tallies = await PackTally.find({ orgId: res.locals.orgId, jobId, taskType }).sort({ createdAt: 1 })
  res.json(tallies)
})

// Add a tally entry (packer)
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'packer') return res.status(403).json({ error: 'forbidden' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const jobId = new mongoose.Types.ObjectId(String((req.body as Record<string, unknown>)?.jobId))
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const tally = await PackTally.create({
      orgId: res.locals.orgId,
      jobId: job._id,
      taskType: fields.taskType,
      count: fields.count,
      cartons: fields.cartons,
      unitsPerCarton: fields.unitsPerCarton,
      loggedByName: fields.loggedByName,
      addedBy: res.locals.uid,
    })
    const used = Array.isArray(req.body.materialsUsed) ? req.body.materialsUsed : []
    if (fields.taskType === 'packer_fill_pouches' && used.length && tally.count > 0) {
      const deltas = consumptionDeltas(used.map((u: any) =>
        ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), tally.count)
      await MaterialLedger.insertMany(deltas.map(d => ({
        orgId: res.locals.orgId, materialId: d.materialId, delta: d.delta,
        reason: 'consumption', jobId: tally.jobId, createdBy: res.locals.uid,
      })))
    }
    res.json(tally)
  } catch (err) {
    console.error('[packtally create]', err)
    res.status(400).json({ error: 'packtally_create_failed' })
  }
})

// Delete a tally entry (packer — correction)
router.delete('/:id', requireAuth, async (req, res) => {
  if (res.locals.role !== 'packer') return res.status(403).json({ error: 'forbidden' })
  try {
    const deleted = await PackTally.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId })
    if (!deleted) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[packtally delete]', err)
    res.status(400).json({ error: 'packtally_delete_failed' })
  }
})

export default router
