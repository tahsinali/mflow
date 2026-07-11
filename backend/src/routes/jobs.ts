import { Router } from 'express'
import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Equipment from '../models/Equipment'
import ConfigAuditLog from '../models/ConfigAuditLog'
import SystemFlag from '../models/SystemFlag'
import PoDraft from '../models/PoDraft'
import { createTasksForJob, releaseHeldJob } from '../services/taskEngine'
import { stageJobToStep } from '../demo/stageJob'
import { workflowFor } from '../workflows/flour'
import { computeStock } from '../services/stock'
import { assignShortId, childShortId } from '../services/shortId'
import { requireAuth, hasRole } from '../middleware/auth'
import MillRun from '../models/MillRun'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { formatForClient } from '../services/clientBatchFormat'
import { parseBatchDate, millStoryProductCode, suggestBatchCode } from '../services/batchCode'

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

// Browsable/searchable job list for lookup (managers + supervisor). Optional q searches shortId /
// poNumber / clientSku / batchCode; status + clientGstin narrow it. Returns display fields with the
// SKU label resolved (ClientSkuMapping), plus the client roster present, for the filters.
const JOB_LIST_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor']
router.get('/list', requireAuth, async (req, res) => {
  if (!JOB_LIST_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId }
  const status = String(req.query.status || '')
  if (status) filter.status = status
  const clientGstin = String(req.query.clientGstin || '')
  if (clientGstin) filter.clientGstin = clientGstin
  const q = String(req.query.q || '').trim()
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ shortId: rx }, { poNumber: rx }, { clientSku: rx }, { batchCode: rx }]
  }
  const jobs = await ProductionJob.find(filter)
    .select('shortId status product grainVariety clientSku clientName clientGstin poNumber packSizeGrams targetUnits packedUnits shortfallUnits dispatchState deliveryDeadline')
    .sort({ deliveryDeadline: 1, createdAt: -1 }).limit(300).lean()
  const skus = [...new Set(jobs.map(j => j.clientSku as string).filter(Boolean))]
  const skuMaps = skus.length ? await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel productLabel').lean() : []
  const labelBySku = new Map<string, string>()
  for (const m of skuMaps) { const l = (m.shortLabel || m.productLabel) as string | undefined; if (l) labelBySku.set(m.clientSku as string, l) }
  const clientByGstin = new Map<string, string>()
  for (const j of jobs) { if (j.clientGstin && !clientByGstin.has(j.clientGstin as string)) clientByGstin.set(j.clientGstin as string, (j.clientName as string) ?? (j.clientGstin as string)) }
  res.json({
    jobs: jobs.map(j => ({
      _id: String(j._id), shortId: j.shortId ?? null, status: j.status,
      skuLabel: labelBySku.get(j.clientSku as string) ?? j.product ?? j.grainVariety ?? null,
      clientName: j.clientName ?? null, clientGstin: j.clientGstin ?? null, poNumber: j.poNumber ?? null,
      packSizeGrams: j.packSizeGrams ?? null, targetUnits: j.targetUnits ?? null, packedUnits: j.packedUnits ?? null,
      shortfallUnits: j.shortfallUnits ?? null, dispatchState: j.dispatchState ?? null, deliveryDeadline: j.deliveryDeadline ?? null,
    })),
    clients: [...clientByGstin.entries()].map(([clientGstin, clientName]) => ({ clientGstin, clientName })).sort((a, b) => a.clientName.localeCompare(b.clientName)),
  })
})

router.get('/:id', requireAuth, async (req, res) => {
  const job = await ProductionJob.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!job) return res.status(404).json({ error: 'Not found' })
  res.json(job)
})

// Batch-code auto-suggestion for the QM's Release Batch Code card (W4g). Resolves the client's format
// (default millstory) and composes an editable suggestion. BOTH formats compose from the MILLING
// (manufacturing) date — default = the job's earliest mill run; the QM may pass ?date=YYYY-MM-DD to
// recompose as they edit it.
//  - millstory: PC + MD + Y; code = 3-letter product code (best-effort from grainVariety/product).
//  - noice: RF+B+DD+M+YY+SKU; code = the SKU's configured 2-digit noiceSkuCode (per ClientSkuMapping).
// When the per-format code is absent, code is null and the QM types it (reason explains why).
router.get('/:id/batch-suggestion', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const job = await ProductionJob.findOne({ _id: req.params.id, orgId }).select('product grainVariety clientGstin clientSku').lean()
  if (!job) return res.status(404).json({ error: 'not_found' })
  const format = await formatForClient(orgId, job.clientGstin as string | undefined)

  // Default milling date = the job's earliest mill run (when milling began). null for non-milled jobs.
  const firstRun = await MillRun.findOne({ orgId, jobId: job._id }).sort({ createdAt: 1 }).select('createdAt').lean()
  const toYmd = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null)
  const defaultDate = toYmd(firstRun?.createdAt as Date | undefined)
  const dateStr = typeof req.query.date === 'string' && req.query.date ? req.query.date : defaultDate
  const d = parseBatchDate(dateStr)

  if (format === 'noice') {
    const map = await ClientSkuMapping.findOne({ orgId, clientGstin: job.clientGstin, clientSku: job.clientSku }).select('noiceSkuCode').lean()
    const skuCode = (map?.noiceSkuCode as string | null) || null
    const code = skuCode ? suggestBatchCode({ kind: 'noice', skuCode }, d) : null
    return res.json({ format, dateBasis: 'milling', defaultDate, skuCode, code, reason: !skuCode ? 'noice_no_code' : !dateStr ? 'no_date' : null })
  }
  const productCode = millStoryProductCode(job.grainVariety as string) ?? millStoryProductCode(job.product as string)
  const code = productCode ? suggestBatchCode({ kind: 'millstory', productCode }, d) : null
  return res.json({
    format, dateBasis: 'milling', defaultDate, productCode: productCode ?? null, code,
    reason: !productCode ? 'product_unmapped' : !dateStr ? 'no_date' : null,
  })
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
    // Clear the standing qc_hold alarm — the hold is resolved by scrapping the job.
    await SystemFlag.updateMany(
      { orgId: res.locals.orgId, type: 'qc_hold', status: { $in: ['open', 'acknowledged'] }, 'payload.jobId': String(job._id) },
      { $set: { status: 'resolved', resolvedBy: res.locals.uid, resolvedAt: new Date() } },
    )
    res.json({ ok: true })
  } catch (err) {
    console.error('[job close]', err)
    res.status(400).json({ error: 'job_close_failed' })
  }
})

// Release a held job back into the flow for re-inspection (managers). Re-opens the failed quality
// gate so the quality owner can re-test; a pass resumes the chain normally. Unlike close (scrap),
// this recovers the lot. plant/ops/quality managers — the same set that can review held jobs.
router.post('/:id/release', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager', 'quality_manager'].some(r => hasRole(res, r))) {
    return res.status(403).json({ error: 'forbidden' })
  }
  try {
    await releaseHeldJob(String(req.params.id), res.locals.orgId, String(res.locals.displayName || res.locals.uid))
    res.json({ ok: true })
  } catch (err: any) {
    if (err?.message === 'Job not found') return res.status(404).json({ error: 'job_not_found' })
    if (['Job not held', 'No held task to re-inspect', 'Held task is not re-openable'].includes(err?.message)) {
      return res.status(409).json({ error: 'job_not_releasable' })
    }
    console.error('[job release]', err)
    res.status(400).json({ error: 'job_release_failed' })
  }
})

// #15: spawn a backorder CHILD job for a completed job's unproduced remainder. We never reopen the
// completed parent (it may already hold FG lots / challan refs); the remainder is a fresh job linked
// back via parentJobId, scheduled to the same dispatch deadline, and pushed onto the parent PO so it
// surfaces on the PO tracker. Managers only.
router.post('/:id/produce-remainder', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const parent = await ProductionJob.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!parent) return res.status(404).json({ error: 'not_found' })
    // Eligible once the job's output is final: packing done (completed) or its units have shipped. Read
    // dispatchState (the authoritative dispatch tracker), not just status — a dispatched job that was
    // later reopened from qc_hold keeps dispatchState:'dispatched' while its status reverts to
    // in_progress, and it still legitimately needs a makeup for the un-produced remainder.
    const parentStatus = parent.get('status') as string
    const parentDispatched = parent.get('dispatchState') === 'dispatched'
    if (!['completed', 'dispatched'].includes(parentStatus) && !parentDispatched) {
      return res.status(409).json({ error: 'job_not_completed' })
    }
    const shortfall = Number(parent.get('shortfallUnits')) || 0
    if (shortfall <= 0) return res.status(409).json({ error: 'no_shortfall' })
    if (parent.get('remainderJobId')) return res.status(409).json({ error: 'remainder_exists' })

    const packG = Number(parent.get('packSizeGrams')) || 0
    // Makeup child inherits its parent's number with a letter suffix (SH-24 -> SH-24a) so the lineage
    // reads at a glance; fall back to a fresh code only if the parent somehow has no short id.
    const parentShort = parent.get('shortId') as string | null
    const shortId = parentShort ? childShortId(parentShort) : await assignShortId(res.locals.orgId, parent.get('grainVariety'))
    const child = await ProductionJob.create({
      shortId,
      orgId: res.locals.orgId,
      product: parent.get('product'),
      productCategory: parent.get('productCategory'),
      qty: packG ? (shortfall * packG) / 1000 : shortfall, unit: parent.get('unit'),
      priority: parent.get('priority'),
      deliveryDeadline: parent.get('deliveryDeadline'),
      clientName: parent.get('clientName'),
      poNumber: parent.get('poNumber'),
      clientSku: parent.get('clientSku'),
      clientGstin: parent.get('clientGstin'),
      unitSellPrice: parent.get('unitSellPrice') ?? undefined,
      hsn: parent.get('hsn') ?? undefined,
      gstRate: parent.get('gstRate') ?? undefined,
      coo: parent.get('coo'),
      grainVariety: parent.get('grainVariety'),
      // Carry the parent's PO allocation onto the makeup. Without it the dispatch-eligibility filter
      // falls back to the child's own packed count as "ordered", and a PO that already had a partial
      // dispatch (parent's units) would net negative and hide the makeup from Prepare Dispatch.
      sourceAllocations: (parent.get('sourceAllocations') as any[] | undefined)?.map(a => ({
        poNumber: a.poNumber, clientGstin: a.clientGstin, units: a.units,
      })),
      packSizeGrams: packG, targetUnits: shortfall, packForm: parent.get('packForm'),
      productionMode: parent.get('productionMode'),
      outsourced: parent.get('outsourced'),
      parentJobId: parent._id,
      createdBy: res.locals.uid,
    })
    await createTasksForJob(child._id.toString(), res.locals.orgId, child.get('productCategory') as string)
    // #15: where does the makeup start? If the leftover intermediate flour covers the shortfall — the
    // shortage was packing-side (pouches ran out, or the shift ended) — skip straight to PACKING so we
    // don't re-mill grain that was already milled (which would double-consume it); the Fill step then
    // draws the leftover flour (and waits there via the stock gate if pouches are still short). But if
    // the FLOUR itself was short, leave the full milling→packing graph so the makeup makes more flour.
    const variety = parent.get('grainVariety') as string | undefined
    const needFlourKg = packG > 0 ? (shortfall * packG) / 1000 : 0
    let flourOnHandKg = Infinity // on any lookup error, fall back to the (common) packing-start path
    if (variety && needFlourKg > 0) {
      try { flourOnHandKg = (await computeStock(res.locals.orgId))[variety]?.onHand ?? 0 }
      catch (err) { console.error('[produce-remainder stock] non-fatal:', err); flourOnHandKg = Infinity }
    }
    const flourShort = needFlourKg > 0 && flourOnHandKg < needFlourKg - 0.01
    const mode = (parent.get('productionMode') as 'in_house' | 'outsourced' | 'repack') ?? 'in_house'
    const packingEntry = workflowFor(mode).find(t => t.stage === 'packing')?.taskType
    if (packingEntry && !flourShort) {
      try { await stageJobToStep(child._id.toString(), packingEntry, 'ready') }
      catch (err) { console.error('[produce-remainder stage] non-fatal:', err) }
    }
    await ProductionJob.findByIdAndUpdate(parent._id, { remainderJobId: child._id })
    // Surface the child on the parent PO's tracker (buildMonitorRows reads createdJobIds).
    const poNumber = parent.get('poNumber')
    if (poNumber) {
      await PoDraft.findOneAndUpdate(
        { orgId: res.locals.orgId, poNumber, status: 'created' },
        { $push: { createdJobIds: child._id } },
      )
    }
    // Resolve the standing shortfall flag for the parent — the remainder is now in production.
    await SystemFlag.updateMany(
      { orgId: res.locals.orgId, type: 'production_shortfall', status: { $in: ['open', 'acknowledged'] }, 'payload.jobId': String(parent._id) },
      { $set: { status: 'resolved', resolvedBy: res.locals.uid, resolvedAt: new Date() } },
    )
    res.json({ ok: true, childJobId: child._id, shortId, startStage: flourShort ? 'milling' : 'packing' })
  } catch (err) {
    console.error('[produce remainder]', err)
    res.status(400).json({ error: 'produce_remainder_failed' })
  }
})

export default router
