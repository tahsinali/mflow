import { Router } from 'express'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { assignChallanNo, assignInvoiceNo } from '../services/challanNumber'
import { gstMode } from '../services/gst'
import { completeDispatchTask } from '../services/taskEngine'
import { recordDispatch } from '../services/finishedGoods'
import { streamChallanPdf, streamChallansPdf } from '../services/challanPdf'
import { streamInvoicePdf } from '../services/invoicePdf'
import { parseGrnPdf } from '../services/grnParse'
import { reconcile, aggregateReceived, challanDispatchedValue, grnMatchStrategy } from '../services/grnReconcile'
import { pdfHash } from '../services/poDedup'
import { refreshCloseoutReconForChallan } from '../services/poCloseout'

const router = Router()
// Who can create/operate a challan — must match the nav (frontend nav/navItems.ts "Create Challan").
const CHALLAN_ROLES = ['packer', 'dispatcher', 'ops_manager', 'plant_manager']
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const canOperate = (res: any) => CHALLAN_ROLES.some(r => hasRole(res, r))
const canManage = (res: any) => MANAGER_ROLES.some(r => hasRole(res, r))

// Packed jobs not yet fully dispatched — candidates for a new challan. Single-client filter optional.
router.get('/eligible', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const jobs = await ProductionJob.find(filter)
    .select('shortId clientName clientGstin clientSku product batchCode packSizeGrams packedUnits cartonCount packedTotalKg targetUnits unitSellPrice hsn gstRate coo dispatchState sourceAllocations deliveryDeadline')
    .sort({ deliveryDeadline: 1 }).limit(500)
  res.json(jobs)
})

// Combined delivery-challan PDF: several challans (typically the per-PO split of one dispatch)
// rendered as one multi-page file. ?ids=a,b,c (comma-separated). Registered before /:id so the
// literal path isn't captured as an :id.
router.get('/combined.pdf', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const ids = String(req.query.ids ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (ids.length === 0) return res.status(400).json({ error: 'no_ids' })
  const [challans, org] = await Promise.all([
    Challan.find({ _id: { $in: ids }, orgId }),
    Organization.findOne({ slug: orgId }),
  ])
  if (challans.length === 0) return res.status(404).json({ error: 'not_found' })
  const company = (org?.get('company') ?? {}) as any
  const byId = new Map(challans.map(c => [String(c._id), c]))
  const list = ids.map(id => byId.get(id)).filter((c): c is NonNullable<typeof c> => !!c)
    .map(c => ({ company, challan: c.toObject() as any }))
  streamChallansPdf(res, list, 'challans')
})

// Challan history: date-filtered list of all challans (any status), newest first. Mirrors the PO
// viewer. Registered before /:id so the literal path isn't captured as an :id.
router.get('/list', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const q: Record<string, unknown> = { orgId }
  const range: Record<string, Date> = {}
  const f = req.query.from ? new Date(String(req.query.from)) : null
  const t = req.query.to ? new Date(String(req.query.to)) : null
  if (f && !isNaN(f.getTime())) range.$gte = f
  if (t && !isNaN(t.getTime())) range.$lte = t
  if (Object.keys(range).length) q.createdAt = range
  const challans = await Challan.find(q).sort({ createdAt: -1 }).limit(500)
    .select('challanNo poNumbers clientName status invoiceNo createdAt dispatchedAt lines').lean()
  const rows = challans.map((c: any) => ({
    _id: String(c._id), challanNo: c.challanNo ?? null, poNumbers: c.poNumbers ?? [],
    clientName: c.clientName ?? null, status: c.status, invoiceNo: c.invoiceNo ?? null,
    createdAt: c.createdAt, dispatchedAt: c.dispatchedAt ?? null,
    units: (c.lines ?? []).reduce((s: number, l: any) => s + (l.dispatchedUnits ?? 0), 0),
  }))
  res.json({ rows })
})

// Create a draft challan from a set of same-client jobs (one line per job; price/tax carried from job).
router.post('/', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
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
    // Cover every member PO of each job: an aggregated job (a multi-PO run) serves several POs, so we
    // union its sourceAllocations' PO numbers — falling back to the primary poNumber for legacy jobs.
    const poNumbers = [...new Set(jobs.flatMap(j => {
      const allocs = (j.get('sourceAllocations') as any[]) ?? []
      const fromAllocs = allocs.map(a => a.poNumber as string).filter(Boolean)
      return fromAllocs.length ? fromAllocs : [j.get('poNumber') as string]
    }).filter(Boolean))]
    const c = await Challan.create({
      orgId, clientGstin: String(jobs[0].get('clientGstin') ?? ''), clientName: jobs[0].get('clientName'),
      poNumbers,
      challanNo: await assignChallanNo(orgId),
      lines, createdBy: res.locals.uid,
    })
    res.json(c)
  } catch (err) {
    console.error('[challan create]', err)
    res.status(400).json({ error: 'challan_create_failed' })
  }
})

// Split a run's packed jobs into one DRAFT challan PER source PO (the "both at once" dispatch): each
// warehouse gets its own challan, pre-filled with that PO's allocated units, then dispatched normally.
// Falls back to the job's own poNumber for non-aggregated jobs, so a mixed selection still groups by PO.
router.post('/split', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const jobIds: string[] = Array.isArray(req.body?.jobIds) ? req.body.jobIds.map(String) : []
  if (jobIds.length === 0) return res.status(400).json({ error: 'no_jobs' })
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId })
  if (jobs.length !== jobIds.length) return res.status(400).json({ error: 'job_not_found' })
  const clients = new Set(jobs.map(j => j.get('clientGstin')))
  if (clients.size > 1) return res.status(400).json({ error: 'mixed_client' })

  // Group challan lines by source PO. A line's dispatchedUnits is that PO's allocation; weight is
  // derived from it (per-PO carton counts aren't tracked, so they're left for the dispatcher to set).
  const linesByPo = new Map<string, any[]>()
  for (const j of jobs) {
    const allocs = ((j.get('sourceAllocations') as any[]) ?? [])
      .filter(a => a.poNumber)
    const effective = allocs.length ? allocs : [{ poNumber: j.get('poNumber'), units: j.get('packedUnits') ?? 0 }]
    const packG = Number(j.get('packSizeGrams')) || 0
    for (const a of effective) {
      const po = String(a.poNumber ?? '')
      if (!po) continue
      const units = Number(a.units) || 0
      const line = {
        jobId: j._id, clientSku: j.get('clientSku'), productLabel: j.get('product'),
        batchCode: j.get('batchCode'), packSizeGrams: j.get('packSizeGrams'),
        dispatchedUnits: units, dispatchedWeightKg: (units * packG) / 1000,
        unitSellPrice: j.get('unitSellPrice'), hsn: j.get('hsn'),
        gstRate: j.get('gstRate'), coo: j.get('coo') ?? 'India',
      }
      if (!linesByPo.has(po)) linesByPo.set(po, [])
      linesByPo.get(po)!.push(line)
    }
  }

  try {
    const challans = []
    for (const [po, lines] of linesByPo) {
      challans.push(await Challan.create({
        orgId, clientGstin: String(jobs[0].get('clientGstin') ?? ''), clientName: jobs[0].get('clientName'),
        poNumbers: [po], challanNo: await assignChallanNo(orgId),
        lines, createdBy: res.locals.uid,
      }))
    }
    res.json({ challans })
  } catch (err) {
    console.error('[challan split]', err)
    res.status(400).json({ error: 'challan_split_failed' })
  }
})

// List challans (most recent first).
router.get('/', requireAuth, async (_req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const items = await Challan.find({ orgId: res.locals.orgId }).sort({ updatedAt: -1 }).limit(200)
  res.json(items)
})

// Discrepancy challans for the ops-manager board. MUST precede GET /:id (route-shadow guard).
router.get('/discrepancies', requireAuth, async (_req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const items = await Challan.find({ orgId: res.locals.orgId, status: 'discrepancy' }).sort({ dispatchedAt: -1 }).limit(200)
  res.json(items)
})

// #5: GRN reconciliation list — every dispatched challan (past draft), paginated (25/page) with
// search by challan no / PO number. Each row carries dispatched value, GRN value, and the variance,
// so reconciliation has a persistent home (not just the ephemeral challan screen). Managers + operators.
router.get('/grn-list', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const PAGE_SIZE = 25
  const page = Math.max(1, Number(req.query.page) || 1)
  const q = String(req.query.q ?? '').trim()
  const filter: Record<string, unknown> = { orgId, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ challanNo: rx }, { poNumbers: rx }, { invoiceNo: rx }]
  }
  const total = await Challan.countDocuments(filter)
  const challans = await Challan.find(filter).sort({ dispatchedAt: -1 })
    .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE)

  // Backfill PO numbers for legacy challans (created before poNumbers was stored) via their jobs.
  const needPo = challans.filter(c => !((c.get('poNumbers') as string[])?.length))
  const jobIds = needPo.flatMap(c => (c.get('lines') as any[]).map(l => l.jobId))
  const poByJob = new Map<string, string>()
  if (jobIds.length) {
    const jobs = await ProductionJob.find({ _id: { $in: jobIds } }).select('poNumber').lean()
    for (const j of jobs) poByJob.set(String(j._id), j.poNumber as string)
  }

  const rows = challans.map(c => {
    const lines = c.get('lines') as any[]
    const mode = (c.get('gstMode') as 'intra' | 'inter') ?? 'inter'
    const dispatchedValue = challanDispatchedValue(
      lines.map(l => ({ clientSku: l.clientSku, dispatchedUnits: Number(l.dispatchedUnits) || 0, unitSellPrice: Number(l.unitSellPrice) || 0, gstRate: Number(l.gstRate) || 0 })),
      mode,
    )
    // Prefer the multi-GRN aggregate; fall back to the legacy single-GRN slot for old challans.
    const recon = c.get('grnReconciliation') ?? c.get('grn')?.reconciliation
    const grnValue = recon ? Number(recon.totalReceivedValue) : null
    const grnCount = (c.get('grns') as any[] | undefined)?.length ?? (c.get('grn')?.uploadedAt ? 1 : 0)
    let poNumbers = (c.get('poNumbers') as string[]) ?? []
    if (!poNumbers.length) poNumbers = [...new Set(lines.map(l => poByJob.get(String(l.jobId))).filter(Boolean) as string[])]
    return {
      _id: String(c._id), challanNo: c.get('challanNo'), poNumbers,
      dispatchedAt: c.get('dispatchedAt'), status: c.get('status'),
      dispatchedValue, grnValue,
      discrepancy: grnValue == null ? null : Math.round((dispatchedValue - grnValue) * 100) / 100,
      grnUploaded: grnCount > 0, grnCount,
    }
  })
  res.json({ rows, page, pageSize: PAGE_SIZE, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) })
})

// One challan.
router.get('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  res.json(c)
})

// Edit a draft: shipment logistics + per-line dispatched qty and inline price fallback (PO-less jobs).
router.patch('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'draft' })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const b = req.body ?? {}
  for (const f of ['driverName', 'driverPhone', 'truckPlate', 'insuranceNo', 'receiverPhone', 'attn', 'vehicleStorageNote'] as const) {
    if (typeof b[f] === 'string') c.set(f, b[f].trim())
  }
  // #6: vehicle storage condition — enum-validated on save.
  if (b.vehicleStorageCondition === 'ok' || b.vehicleStorageCondition === 'not_ok') c.set('vehicleStorageCondition', b.vehicleStorageCondition)
  if (Array.isArray(b.lines)) {
    const lines = c.get('lines')
    for (const patch of b.lines) {
      const i = Number(patch?.index)
      if (!Number.isInteger(i) || i < 0 || i >= lines.length) continue
      if (patch.dispatchedUnits !== undefined) { const n = Number(patch.dispatchedUnits); if (Number.isFinite(n) && n >= 0) lines[i].dispatchedUnits = n }
      if (patch.dispatchedCartons !== undefined) { const n = Number(patch.dispatchedCartons); if (Number.isFinite(n) && n >= 0) lines[i].dispatchedCartons = n }
      if (patch.unitSellPrice !== undefined) { const n = Number(patch.unitSellPrice); if (Number.isFinite(n) && n >= 0) lines[i].unitSellPrice = n }
      if (typeof patch.hsn === 'string') lines[i].hsn = patch.hsn.trim()
      if (patch.gstRate !== undefined) { const n = Number(patch.gstRate); if (Number.isFinite(n) && n >= 0) lines[i].gstRate = n }
    }
    c.markModified('lines')
  }
  try { await c.save(); res.json(c) }
  catch (err) { console.error('[challan patch]', err); res.status(400).json({ error: 'challan_update_failed' }) }
})

// Dispatch a draft: assign numbers, set GST mode, flip jobs, complete dispatch tasks. Atomic-ish.
router.post('/:id/dispatch', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId, status: 'draft' })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const org = await Organization.findOne({ slug: orgId })
  const orgGstin = org?.get('company')?.gstin
  // Price/tax already live on each line (carried from the job at draft, or entered inline for
  // PO-less jobs). Block dispatch if any line is still missing what the invoice needs.
  const missing = c.get('lines')
    .filter((ln: any) => ln.unitSellPrice == null || ln.gstRate == null || !ln.hsn)
    .map((ln: any) => ln.clientSku)
  if (missing.length) return res.status(400).json({ error: 'pricing_missing', skus: missing })
  c.set({ invoiceNo: await assignInvoiceNo(orgId), gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched',
          dispatchedBy: res.locals.uid, dispatchedAt: new Date() })
  await c.save()
  // Flip jobs + complete their dispatch tasks.
  for (const ln of c.get('lines')) {
    const job = await ProductionJob.findById(ln.jobId)
    if (!job) continue
    const full = (ln.dispatchedUnits ?? 0) >= (job.get('packedUnits') ?? 0)
    await ProductionJob.findByIdAndUpdate(ln.jobId, {
      dispatchState: full ? 'dispatched' : 'partially_dispatched',
      challanId: c._id, ...(full ? { status: 'dispatched' } : {}),
    })
    // Finished-goods OUT: decrement the job's FG lot by the dispatched units (no-op if no FG lot).
    try { await recordDispatch(orgId, ln.jobId, Number(ln.dispatchedUnits) || 0, c._id, res.locals.uid) }
    catch (err) { console.error('[recordDispatch] non-fatal:', err) }
    await completeDispatchTask(orgId, String(ln.jobId), res.locals.uid)
  }
  res.json(c)
})

// Delivery challan PDF (quantity-only; ships with goods).
router.get('/:id/challan.pdf', requireAuth, async (req, res) => {
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  streamChallanPdf(res, { company: (org?.get('company') ?? {}) as any, challan: c.toObject() as any })
})

// Tax invoice PDF (priced; only after dispatch — invoice numbers are assigned then).
router.get('/:id/invoice.pdf', requireAuth, async (req, res) => {
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') === 'draft') return res.status(400).json({ error: 'not_dispatched' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  streamInvoicePdf(res, { company: (org?.get('company') ?? {}) as any, challan: c.toObject() as any })
})

// Upload the client's GRN PDF → parse received qty → reconcile vs dispatched qty + invoiced value.
router.post('/:id/grn', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') === 'draft') return res.status(400).json({ error: 'not_dispatched' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  // One GRN per PO / challan — reject a second upload (a challan is now one PO).
  const priorGrns = (c.get('grns') as any[] | undefined) ?? []
  if (priorGrns.length > 0 || (c.get('grn') as any)?.uploadedAt) return res.status(400).json({ error: 'grn_exists' })
  try {
    const fileHash = pdfHash(dataBase64)
    const parsed = await parseGrnPdf(dataBase64)
    // #5: PO-match guard — refuse a GRN that names a PO not on this challan.
    let challanPos = (c.get('poNumbers') as string[]) ?? []
    if (!challanPos.length) {
      const jobs = await ProductionJob.find({ _id: { $in: (c.get('lines') as any[]).map(l => l.jobId) } }).select('poNumber').lean()
      challanPos = [...new Set(jobs.map(j => j.poNumber as string).filter(Boolean))]
    }
    if (parsed.poNumber && challanPos.length && !challanPos.some(p => p.toUpperCase() === parsed.poNumber!.toUpperCase())) {
      return res.status(400).json({ error: 'po_mismatch', grnPo: parsed.poNumber, challanPos })
    }

    // Existing uploads, migrating a legacy single `grn` into the array on first touch.
    const existing = (c.get('grns') as any[] | undefined)?.map(u => (u.toObject ? u.toObject() : u)) ?? []
    let uploads = existing
    if (!uploads.length) {
      const legacy = c.get('grn')
      if (legacy?.uploadedAt) uploads = [{ uploadedAt: legacy.uploadedAt, fileHash: legacy.fileHash, parsedLines: legacy.parsedLines }]
    }
    // Don't count the same GRN file twice.
    if (uploads.some(u => u.fileHash === fileHash)) return res.status(409).json({ error: 'duplicate_grn' })
    uploads.push({ uploadedAt: new Date(), fileHash, poNumber: parsed.poNumber ?? undefined, parsedLines: parsed.lines })

    const lite = c.get('lines').map((l: any) => ({ clientSku: l.clientSku, batchCode: l.batchCode,
      dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice ?? 0, gstRate: l.gstRate ?? 0 }))
    // Per-client match strategy: NOICE/Moksh GRNs use their own lot numbers → match on SKU only.
    const matchBy = grnMatchStrategy(c.get('clientGstin'))
    // Reconcile the SUM of received qty across every uploaded GRN (a PO group needs several).
    const allLines = uploads.flatMap(u => (u.parsedLines as any[]).map(p => ({ clientSku: p.clientSku, batchCode: p.batchCode ?? undefined, receivedQty: p.receivedQty })))
    const recon = reconcile(lite, aggregateReceived(allLines, matchBy), c.get('gstMode') ?? 'inter', matchBy)
    c.set({ grns: uploads, grnReconciliation: recon,
            status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled' })
    c.markModified('grns')
    await c.save()
    // If this PO already closed, fill in the snapshot's reconGap (best-effort, non-fatal).
    try { await refreshCloseoutReconForChallan(orgId, String(c._id)) } catch (e) { console.error('[closeout recon refresh]', e) }
    res.json(c)
  } catch (err) {
    console.error('[challan grn]', err)
    res.status(400).json({ error: 'grn_parse_failed' })
  }
})

export default router
