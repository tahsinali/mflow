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
import { drawableFlourKg, boughtInFlourOnHand, whiteLabelFgOnHand } from '../services/availability'
import { emitFlag } from '../services/flags'

const router = Router()

// The poolable packing tasks that accept incremental count entries.
const PACK_TASK_TYPES = [
  'packer_code_all_pouches',
  'packer_apply_labels',
  'packer_fill_pouches',
  'packer_seal_pouches',
  'packer_box_and_carton',
]

// Physical-quantity flow: a packing step can't tally more units than the steps it flows FROM produced.
// Each predecessor is an INDEPENDENT ceiling, enforced only when that task exists on the job — so
// article-type variants that omit a step aren't false-blocked (printed-pouch jobs have no apply_labels
// task; W4 merged-graph jobs have no fill/seal task). Net effect on the fill / terminal-carton step:
//   filled ≤ min(coded, labelled)
// — you can't fill or carton a pouch that wasn't batch-coded AND labelled. On a merged-graph job the
// terminal Pack card has no fill/seal predecessor, so code+label are what bind it directly.
const QTY_PREDECESSORS: Record<string, string[]> = {
  packer_fill_pouches: ['packer_code_all_pouches', 'packer_apply_labels'],
  packer_seal_pouches: ['packer_fill_pouches'],
  packer_box_and_carton: ['packer_seal_pouches', 'packer_code_all_pouches', 'packer_apply_labels'],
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
    const requestedCount = fields.count   // what the packer asked to log — before any shortage cap below
    // The packer already physically did SOME of the work by the time any of these gates trip — never
    // silently reject it and never silently truncate it either. Each gate below stops and shows the
    // exact shortfall UNLESS the packer has already confirmed (confirmShortage: true, sent only after
    // they've seen the number and chosen "log what's covered now" over "notify Supervisor and wait");
    // only then does it log at the capped count. A flag is raised either way something got capped, for
    // passive visibility — separate from the packer's own explicit notify-shortage call.
    const confirmShortage = (req.body as Record<string, unknown>)?.confirmShortage === true
    let cappedFrom: number | null = null
    let cappedByMaterial: { id: string; name: string; have: number; required: number } | null = null

    // Integrity: a downstream packing count can't exceed any upstream quantity it flows from — you can't
    // seal more than you filled, carton more than you sealed, or fill/carton more than you coded AND
    // labelled. Each predecessor is checked independently, but only when that task exists on THIS job's
    // graph (a merged-graph job has no fill/seal task; a printed-pouch job has no apply_labels task), so
    // absent steps skip rather than false-block. The tightest applicable ceiling is what bites.
    const preds = QTY_PREDECESSORS[fields.taskType] ?? []
    if (preds.length) {
      const sumOf = async (tt: string) => {
        const rows = await PackTally.find({ orgId: res.locals.orgId, jobId: job._id, taskType: tt }).select('count').lean()
        return rows.reduce((s, r) => s + (r.count as number), 0)
      }
      const doneSoFar = await sumOf(fields.taskType)
      for (const predTask of preds) {
        if (!(await Task.exists({ orgId: res.locals.orgId, jobId: job._id, taskType: predTask }))) continue
        const upstream = await sumOf(predTask)
        if (doneSoFar + fields.count > upstream) {
          return res.status(400).json({ error: 'exceeds_upstream', cap: upstream, done: doneSoFar, want: fields.count, upstreamTask: predTask })
        }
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
    // Set when this tally is explicitly confirmed to draw same-variety bought-in flour (milled short).
    let usedBoughtIn = false
    if (isFlourDrawStep) {
      const productionMode = job.get('productionMode')
      // Outsourced = bought already packed; stock is received white-label finished goods (units), keyed
      // by clientSku. Cap cartoning at what's been received (received − dispatched), NOT a raw material
      // or the flour pool. drawableFlourKg returns null for outsourced, so the kg gate below is skipped.
      if (productionMode === 'outsourced') {
        const sku = job.get('clientSku') as string | undefined
        if (sku) {
          const fgUnits = await whiteLabelFgOnHand(res.locals.orgId, sku)
          const priorRows = await PackTally.find({ orgId: res.locals.orgId, jobId: job._id, taskType: fields.taskType }).select('count').lean()
          const doneSoFar = priorRows.reduce((s, r) => s + (Number(r.count) || 0), 0)
          if (doneSoFar + fields.count > fgUnits + 1e-6) {
            const maxUnits = Math.max(0, Math.floor(fgUnits - doneSoFar))
            if (maxUnits <= 0 || !confirmShortage) {
              return res.status(409).json({
                error: 'insufficient_finished_goods', availableUnits: fgUnits,
                done: doneSoFar, want: fields.count, maxUnits,
              })
            }
            cappedFrom = requestedCount
            fields.count = maxUnits
          }
        }
      }
      const isInHouse = productionMode !== 'repack' && productionMode !== 'outsourced'
      const variety = job.get('grainVariety') as string | undefined
      // `available` is the primary pool: milled QC-passed flour for in-house, or the variety's raw
      // material for repack/outsourced (that branch already draws bought-in material — no fallback there).
      const available = await drawableFlourKg(res.locals.orgId, {
        grainVariety: variety, packSizeGrams: job.get('packSizeGrams'), productionMode,
      })
      if (available != null) {
        const perUnitKg = Number(job.get('packSizeGrams')) / 1000
        const requiredKg = fields.count * perUnitKg
        // +1e-6 tolerance so an exact-fit tally (pool → exactly 0) is allowed, not tripped by float drift.
        if (requiredKg > available + 1e-6) {
          // In-house milled short: same-variety bought-in flour may cover the remainder, but the switch
          // to bought-in provenance must be an explicit, logged operator decision (confirm-before-switch),
          // not a silent draw. Repack/outsourced have no fallback — they already draw bought-in material.
          const boughtIn = isInHouse && variety ? await boughtInFlourOnHand(res.locals.orgId, variety) : 0
          const totalAvailable = available + boughtIn
          if (isInHouse && requiredKg <= totalAvailable + 1e-6) {
            // Bought-in covers the shortfall. Require confirmation unless already given.
            if (req.body?.useBoughtIn !== true) {
              return res.status(409).json({
                error: 'bought_in_confirm_required', variety,
                milledAvailableKg: available, boughtInOnHandKg: boughtIn,
                shortfallKg: requiredKg - available, requiredKg,
              })
            }
            // confirmed → fall through; `usedBoughtIn` is persisted on the tally below.
            usedBoughtIn = true
          } else {
            // Neither milled (nor bought-in, for in-house) can cover → genuine shortage.
            const maxUnits = perUnitKg > 0 ? Math.floor((totalAvailable + 1e-6) / perUnitKg) : 0
            if (maxUnits <= 0 || !confirmShortage) {
              return res.status(409).json({ error: 'insufficient_flour', availableKg: totalAvailable, requiredKg, maxUnits })
            }
            cappedFrom = requestedCount
            fields.count = maxUnits
          }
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

      // Packing-material gate: the packer already physically used whatever material was on the shelf —
      // rejecting the whole entry when ONE material falls short would leave the ledger out of sync with
      // that (real, already-happened) consumption. So instead of blocking, cap the logged count at
      // whatever's genuinely achievable (the tightest material across everything used) and flag the
      // shortfall; only reject outright when NOTHING is achievable. Aggregate with the SAME per-entry
      // rounding consumptionDeltas uses below, so the cap matches exactly what would be deducted.
      const ledger = await MaterialLedger.find({ orgId: res.locals.orgId, materialId: { $in: ids } })
        .select('materialId delta').lean()
      const onHand = computeOnHand(ledger.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
      const wantByMat = new Map<string, number>()
      for (const d of consumptionDeltas(used.map((u: any) => ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), fields.count)) {
        wantByMat.set(d.materialId, (wantByMat.get(d.materialId) ?? 0) + -d.delta)
      }
      let materialCap: number | null = null
      let bindingMaterial: { id: string; name: string; have: number; required: number } | null = null
      for (const [materialId, required] of wantByMat) {
        const have = onHand[materialId] ?? 0
        if (required > have + 1e-6) {
          const maxUnits = required > 0 ? Math.floor(fields.count * (have + 1e-6) / required) : 0
          if (materialCap == null || maxUnits < materialCap) {
            materialCap = maxUnits
            bindingMaterial = { id: materialId, name: nameById.get(materialId) ?? 'material', have, required }
          }
        }
      }
      if (materialCap != null && materialCap < requestedCount) {
        if (materialCap <= 0 || !confirmShortage) {
          return res.status(409).json({
            error: 'insufficient_material', materialId: bindingMaterial!.id, name: bindingMaterial!.name,
            availableQty: bindingMaterial!.have, requiredQty: bindingMaterial!.required, maxUnits: Math.max(0, materialCap),
          })
        }
        cappedFrom = requestedCount
        cappedByMaterial = bindingMaterial
        fields.count = materialCap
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
      usedBoughtIn,
      usedBoughtInBy: usedBoughtIn ? res.locals.uid : undefined,
    })

    if (used.length && allowedCats.length && tally.count > 0) {
      const deltas = consumptionDeltas(used.map((u: any) =>
        ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), tally.count)
      await MaterialLedger.insertMany(deltas.map(d => ({
        orgId: res.locals.orgId, materialId: d.materialId, delta: d.delta,
        reason: 'consumption', jobId: tally.jobId, createdBy: res.locals.uid,
      })))
    }
    if (cappedFrom != null) {
      try {
        const shortageDetail = cappedByMaterial ? `${cappedByMaterial.have} ${cappedByMaterial.name} on hand (needed ${cappedByMaterial.required})` : 'not enough on hand'
        await emitFlag({
          orgId: res.locals.orgId, type: 'packing_shortage_confirmed', source: 'packing', severity: 'info',
          audience: ['inventory_manager', 'supervisor', 'ops_manager', 'plant_manager'],
          message: `${fields.loggedByName || 'A packer'} asked to log ${cappedFrom} but only had ${shortageDetail} — confirmed logging ${fields.count} instead.`,
          payload: { jobId: String(job._id), taskType: fields.taskType, requestedCount: cappedFrom, loggedCount: fields.count, ...(cappedByMaterial ?? {}) },
          createdBy: res.locals.uid,
        })
      } catch (e) { console.error('[packing_shortage_confirmed flag] non-fatal:', e) }
    }
    res.json({ ...tally.toObject(), requestedCount: cappedFrom ?? tally.count })
  } catch (err) {
    console.error('[packtally create]', err)
    res.status(400).json({ error: 'packtally_create_failed' })
  }
})

// The packer can't top up packing material / flour / bought-in finished goods themselves — that's
// purchasing/inventory's call. This just raises a visible, role-targeted flag so the Supervisor knows
// a task is blocked on it, same mechanism as every other "notify" moment in the app.
router.post('/notify-shortage', requireAuth, async (req, res) => {
  if (!hasRole(res, 'packer')) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const jobId = typeof b.jobId === 'string' ? b.jobId : ''
  const taskType = typeof b.taskType === 'string' ? b.taskType : ''
  const label = typeof b.label === 'string' ? b.label.trim() : 'stock'
  if (!jobId || !mongoose.isValidObjectId(jobId) || !PACK_TASK_TYPES.includes(taskType) || !label) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId }).select('shortId clientSku').lean()
    await emitFlag({
      orgId: res.locals.orgId, type: 'packing_shortage_reported', source: 'packing', severity: 'critical',
      audience: ['supervisor', 'inventory_manager', 'ops_manager', 'plant_manager'],
      message: `${(job as any)?.shortId ?? 'A job'} is stuck on ${label} — out of stock. Waiting on a new delivery.`,
      payload: { jobId, taskType, label },
      createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[packtally notify-shortage]', err)
    res.status(400).json({ error: 'notify_failed' })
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
