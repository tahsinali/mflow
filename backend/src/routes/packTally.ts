import { Router } from 'express'
import mongoose from 'mongoose'
import PackTally from '../models/PackTally'
import ProductionJob from '../models/ProductionJob'
import MaterialLedger from '../models/MaterialLedger'
import { requireAuth, hasRole } from '../middleware/auth'
import { consumptionDeltas, categoriesForTask, computeOnHand } from '../services/materials'
import PackingMaterial from '../models/PackingMaterial'
import Task from '../models/Task'
import { reverseTallyMaterials } from '../services/reopenRelease'
import { drawableFlourKg } from '../services/availability'

const router = Router()

// The poolable packing tasks that accept incremental count entries.
const PACK_TASK_TYPES = [
  'packer_code_all_pouches',
  'packer_apply_labels',
  'packer_fill_pouches',
  'packer_seal_pouches',
  'packer_box_and_carton',
]

// Physical-quantity flow: a step can't tally more units than the step it flows from produced.
// (Only the unambiguous physical links — seal←fill, carton←seal. Code/label↔fill is article-type-
// dependent and uses the leftover mechanism, so it's intentionally not capped here.)
const QTY_PREDECESSOR: Record<string, string> = {
  packer_seal_pouches: 'packer_fill_pouches',
  packer_box_and_carton: 'packer_seal_pouches',
}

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

// Add a tally entry (packer). Deducts the materials this task consumes (per categoriesForTask),
// validating that every submitted material belongs to a category legal for this task.
router.post('/', requireAuth, async (req, res) => {
  if (!hasRole(res, 'packer')) return res.status(403).json({ error: 'forbidden' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const jobId = new mongoose.Types.ObjectId(String((req.body as Record<string, unknown>)?.jobId))
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })

    // Integrity: a downstream packing count can't exceed the upstream physical quantity it flows from
    // — you can't seal more than you filled, or carton more than you sealed. (The code/label↔fill
    // links are article-type-dependent and use the leftover mechanism instead, so they're not capped.)
    const predTask = QTY_PREDECESSOR[fields.taskType]
    // W4: merged-graph jobs have no separate fill/seal task — the terminal Pack card IS the sealed-count
    // entry point, so there's no upstream tally to cap against. Only enforce the physical-flow cap when
    // the predecessor step actually exists for this job (i.e. in-flight jobs created before the merge).
    if (predTask && await Task.exists({ orgId: res.locals.orgId, jobId: job._id, taskType: predTask })) {
      const sumOf = async (tt: string) => {
        const rows = await PackTally.find({ orgId: res.locals.orgId, jobId: job._id, taskType: tt }).select('count').lean()
        return rows.reduce((s, r) => s + (r.count as number), 0)
      }
      const [doneSoFar, upstream] = await Promise.all([sumOf(fields.taskType), sumOf(predTask)])
      if (doneSoFar + fields.count > upstream) {
        return res.status(400).json({ error: 'exceeds_upstream', cap: upstream, done: doneSoFar, want: fields.count, upstreamTask: predTask })
      }
    }

    // Intermediate-goods negativity gate: a flour-drawing tally (the fill step, or the terminal Pack
    // card for merged-graph jobs that have no fill task) can't be logged if it would draw more flour
    // than is currently on hand — i.e. drive the intermediate-goods pool negative. Checked LIVE per
    // entry, NOT upfront: sieved flour keeps arriving through the day, so a blocked packer simply logs
    // less now and retries the rest once more flour is on hand. Coding/label/seal steps draw no flour.
    const isFlourDrawStep = fields.taskType === 'packer_fill_pouches' ||
      (fields.taskType === 'packer_box_and_carton' &&
        !(await Task.exists({ orgId: res.locals.orgId, jobId: job._id, taskType: 'packer_fill_pouches' })))
    if (isFlourDrawStep) {
      const available = await drawableFlourKg(res.locals.orgId, {
        grainVariety: job.get('grainVariety'), packSizeGrams: job.get('packSizeGrams'),
        productionMode: job.get('productionMode'),
      })
      if (available != null) {
        const perUnitKg = Number(job.get('packSizeGrams')) / 1000
        const requiredKg = fields.count * perUnitKg
        // +1e-6 tolerance so an exact-fit tally (pool → exactly 0) is allowed, not tripped by float drift.
        if (requiredKg > available + 1e-6) {
          const maxUnits = perUnitKg > 0 ? Math.floor((available + 1e-6) / perUnitKg) : 0
          return res.status(409).json({ error: 'insufficient_flour', availableKg: available, requiredKg, maxUnits })
        }
      }
    }

    const used = Array.isArray(req.body.materialsUsed) ? req.body.materialsUsed : []
    const allowedCats = categoriesForTask(fields.taskType)
    // Validate submitted materials are legal for this task BEFORE creating the tally.
    if (used.length) {
      if (!allowedCats.length) return res.status(400).json({ error: 'invalid_value' })
      const ids = used.map((u: any) => String(u.materialId))
      const mats = await PackingMaterial.find({ _id: { $in: ids }, orgId: res.locals.orgId })
        .select('category name').lean()
      const catById = new Map(mats.map(m => [String(m._id), m.category as string]))
      const nameById = new Map(mats.map(m => [String(m._id), m.name as string]))
      const allLegal = used.every((u: any) => allowedCats.includes(catById.get(String(u.materialId)) ?? ''))
      if (!allLegal) return res.status(400).json({ error: 'invalid_value' })

      // Packing-material negativity gate: a tally can't consume more of a packing material (batch-coded
      // pouches, labels, cartons…) than is on hand — that would drive its stock negative. Same live,
      // point-in-time rule as the flour gate: block the tally rather than log a phantom consumption.
      // Aggregate with the SAME per-entry rounding consumptionDeltas uses below, so the check matches
      // exactly what would be deducted.
      const ledger = await MaterialLedger.find({ orgId: res.locals.orgId, materialId: { $in: ids } })
        .select('materialId delta').lean()
      const onHand = computeOnHand(ledger.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
      const wantByMat = new Map<string, number>()
      for (const d of consumptionDeltas(used.map((u: any) => ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), fields.count)) {
        wantByMat.set(d.materialId, (wantByMat.get(d.materialId) ?? 0) + -d.delta)
      }
      for (const [materialId, required] of wantByMat) {
        const have = onHand[materialId] ?? 0
        if (required > have + 1e-6) {
          const maxUnits = required > 0 ? Math.floor(fields.count * (have + 1e-6) / required) : 0
          return res.status(409).json({
            error: 'insufficient_material', materialId, name: nameById.get(materialId) ?? 'material',
            availableQty: have, requiredQty: required, maxUnits,
          })
        }
      }
    }

    // Persist what this tally consumed so the deduction can be reversed on delete/reopen.
    const materialsUsed = used.length && allowedCats.length
      ? used.map((u: any) => ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) }))
      : []
    const tally = await PackTally.create({
      orgId: res.locals.orgId,
      jobId: job._id,
      taskType: fields.taskType,
      count: fields.count,
      cartons: fields.cartons,
      unitsPerCarton: fields.unitsPerCarton,
      loggedByName: fields.loggedByName,
      addedBy: res.locals.uid,
      materialsUsed,
    })

    if (used.length && allowedCats.length && tally.count > 0) {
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

// Delete a tally entry (packer — correction). Returns the materials this tally consumed to stock.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!hasRole(res, 'packer')) return res.status(403).json({ error: 'forbidden' })
  try {
    const deleted = await PackTally.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId })
    if (!deleted) return res.status(404).json({ error: 'not_found' })
    try { await reverseTallyMaterials(deleted, res.locals.orgId, res.locals.uid) }
    catch (e) { console.error('[packtally delete reversal] non-fatal:', e) }
    res.json({ ok: true })
  } catch (err) {
    console.error('[packtally delete]', err)
    res.status(400).json({ error: 'packtally_delete_failed' })
  }
})

export default router
