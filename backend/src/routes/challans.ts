import { Router } from 'express'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { assignChallanNo } from '../services/challanNumber'
import { gstMode } from '../services/gst'
import { completeDispatchTask } from '../services/taskEngine'
import { recordDispatch } from '../services/finishedGoods'
import { upsertReceivableForChallan, reconcileReceivableCreditForPo } from '../services/accountEntries'
import { spawnRemainderJob } from '../services/makeup'
import { dispatchedToPo, orderedForPoBySku, dispatchedTotalByJob, validateDispatchLines, refreshJobDispatchState, closeMemberPo, draftForMemberPo, isPoClosed } from '../services/dispatchOps'
import { maybeCompletePo } from '../services/poExpiry'
import { buildDispatchHistory } from '../services/dispatchHistory'
import { reReconcilePoGrn, removeGrnDoc, moveGrnDoc } from '../services/grnReceipt'
import { lineValue } from '../services/grnReconcile'
import { resolvePoForClient } from '../services/grnMatch'
import { recognizeDispatchFromGrn } from '../services/grnDispatchRecognition'
import GrnReceipt from '../models/GrnReceipt'
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { shortNameMap } from '../services/clientShortNames'
import { getPoDispatchLines } from '../services/poDispatchDetail'

const router = Router()
// Who can create/operate a challan — must match the nav (frontend nav/navItems.ts "Create Challan").
const CHALLAN_ROLES = ['supervisor', 'ops_manager', 'plant_manager']
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const canOperate = (res: any) => CHALLAN_ROLES.some(r => hasRole(res, r))
const canManage = (res: any) => MANAGER_ROLES.some(r => hasRole(res, r))

// Packed jobs not yet fully dispatched — candidates for a new challan. Single-client filter optional.
router.get('/eligible', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const [jobs, shortNames] = await Promise.all([
    ProductionJob.find(filter)
      .select('shortId clientName clientGstin clientSku product batchCode packSizeGrams packedUnits cartonCount packedTotalKg targetUnits unitSellPrice hsn gstRate coo dispatchState sourceAllocations deliveryDeadline poNumber')
      .sort({ deliveryDeadline: 1 }).limit(500).lean(),
    shortNameMap(orgId),
  ])
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobs.map(j => String(j._id)))
  const out: any[] = []
  for (const j of jobs) {
    const packed = Number(j.packedUnits) || 0
    // Skip intermediate production jobs (milled flour for a blend, e.g. "Milling: sp_green_moong"):
    // they have no pack size AND no customer linkage, so there are nothing sellable to dispatch. Without
    // this they fall through the no-PO branch below and wrongly appear in Prepare Dispatch. (A real
    // make-to-stock finished good has a pack size; an unpacked-but-ordered job keeps its PO/SKU.)
    const packG = Number(j.packSizeGrams) || 0
    const hasCustomer = !!(j.poNumber || j.clientSku || ((j.sourceAllocations as any[])?.length))
    if (packG <= 0 && !hasCustomer) continue
    if ((alreadyByJob.get(String(j._id)) ?? 0) >= packed && packed > 0) continue   // fully dispatched
    const allocs = ((j.sourceAllocations as any[]) ?? [])
    const pos = allocs.length ? allocs.map(a => ({ po: a.poNumber as string, g: (a.clientGstin as string) ?? (j.clientGstin as string) })) : [{ po: j.poNumber as string, g: j.clientGstin as string }]
    let eligible = false
    for (const { po, g } of pos) {
      // No-PO leg: unconstrained by any order cap. The base query already drops fully-dispatched jobs
      // (dispatchState !== 'dispatched'), so a completed no-PO job stays eligible until fully dispatched.
      if (!po) { eligible = true; break }
      if (await isPoClosed(orgId, po, g)) continue                                   // closed PO contributes nothing
      const ordered = allocs.length ? (allocs.find(a => a.poNumber === po)?.units ?? 0) : packed
      const disp = (await dispatchedToPo(orgId, po, g)).get(j.clientSku as string) ?? 0
      if (Number(ordered) - disp > 0) { eligible = true; break }                     // open PO with remaining
    }
    if (eligible) out.push({ ...j, clientShortName: shortNames.get(j.clientGstin as string) ?? null })
  }
  res.json(out)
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

  // Idempotent re-entry: drop any existing DRAFT challans referencing these jobs so re-splitting a
  // partially-dispatched selection never accumulates stray drafts (the duplicate-challan root cause).
  await Challan.deleteMany({ orgId, status: 'draft', 'lines.jobId': { $in: jobs.map(j => j._id) } })
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobIds)

  // Group challan lines by source PO. A line's dispatchedUnits is the REMAINING units for that PO/SKU
  // (ordered − already dispatched to the PO, capped by packed − already dispatched overall); weight is
  // derived from it. W4f: cartons are apportioned pro-rata (cartonCount × units/packedUnits, rounded)
  // as a starting estimate the dispatcher can adjust on the challan.
  const linesByPo = new Map<string, any[]>()
  for (const j of jobs) {
    const allocs = ((j.get('sourceAllocations') as any[]) ?? [])
      .filter(a => a.poNumber)
    let effective: any[] = allocs
    if (!effective.length) {
      // No per-PO allocation (single-PO job): the "order" for this SKU is the PO's ORDERED qty, not this
      // job's packed count. Using packedUnits capped a makeup job at packed − siblings-already-dispatched
      // (JW-2a: 154 − 97 = 57) because orderedRemaining below subtracts PO/SKU-level dispatch, which
      // includes sibling makeup jobs. Look up the real order so the cap is min(order-remaining, packed-left);
      // fall back to packedUnits only if the draft is gone.
      const po = String(j.get('poNumber') ?? '')
      const sku = String(j.get('clientSku') ?? '')
      const draft = po ? await draftForMemberPo(orgId, po, String(j.get('clientGstin') ?? '')) : null
      const ordered = draft ? (orderedForPoBySku(draft, po).get(sku) ?? 0) : 0
      effective = [{ poNumber: po, units: ordered || (Number(j.get('packedUnits')) || 0) }]
    }
    const packG = Number(j.get('packSizeGrams')) || 0
    const dispByPo = new Map<string, Map<string, number>>()   // po -> (sku -> dispatched)
    // Apportion the job's still-packed-but-undispatched units across its member POs (in allocation
    // order) instead of recomputing the same full remainder for every PO — otherwise a partially-packed
    // job's per-PO prefills sum to more than what's actually packed (the over-fill bug: cap-2 409s with
    // no single line over its own cap).
    let packedLeft = (Number(j.get('packedUnits')) || 0) - (alreadyByJob.get(String(j._id)) ?? 0)
    for (const a of effective) {
      const po = String(a.poNumber ?? '')
      if (!po) continue
      if (!dispByPo.has(po)) dispByPo.set(po, await dispatchedToPo(orgId, po, String(j.get('clientGstin') ?? '')))
      const sku = String(j.get('clientSku') ?? '')
      const orderedRemaining = (Number(a.units) || 0) - (dispByPo.get(po)!.get(sku) ?? 0)
      const units = Math.max(0, Math.min(orderedRemaining, packedLeft))
      packedLeft -= units
      if (units <= 0) continue                                 // nothing left to dispatch for this PO/SKU
      const jobCartons = Number(j.get('cartonCount')) || 0
      const jobPacked = Number(j.get('packedUnits')) || 0
      const line = {
        jobId: j._id, clientSku: j.get('clientSku'), productLabel: j.get('product'),
        batchCode: j.get('batchCode'), packSizeGrams: j.get('packSizeGrams'),
        dispatchedUnits: units, dispatchedWeightKg: (units * packG) / 1000,
        // Pro-rata carton estimate for this partial line (dispatcher can adjust on the challan).
        dispatchedCartons: jobCartons > 0 && jobPacked > 0 ? Math.round((jobCartons * units) / jobPacked) : undefined,
        unitSellPrice: j.get('unitSellPrice'), hsn: j.get('hsn'),
        gstRate: j.get('gstRate'), coo: j.get('coo') ?? 'India',
      }
      if (!linesByPo.has(po)) linesByPo.set(po, [])
      linesByPo.get(po)!.push(line)
    }
  }
  // Guard: merge any lines that share (jobId, SKU, batch) within a PO. A job carrying two allocations to
  // the same PO would otherwise emit two identical lines (the CH/241 951845×2 double-entry) — sum them so
  // one SKU appears once per challan with the combined quantity.
  for (const [po, lines] of linesByPo) {
    const merged = new Map<string, any>()
    for (const l of lines) {
      const k = `${String(l.jobId)}|${l.clientSku}|${l.batchCode ?? ''}`
      const ex = merged.get(k)
      if (ex) {
        ex.dispatchedUnits += l.dispatchedUnits
        ex.dispatchedWeightKg += l.dispatchedWeightKg
        if (l.dispatchedCartons != null) ex.dispatchedCartons = (ex.dispatchedCartons ?? 0) + l.dispatchedCartons
      } else merged.set(k, { ...l })
    }
    linesByPo.set(po, [...merged.values()])
  }
  if (linesByPo.size === 0) return res.status(400).json({ error: 'nothing_to_dispatch' })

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

// Discrepancy GRN receipts for the ops-manager board. MUST precede GET /:id (route-shadow guard).
router.get('/discrepancies', requireAuth, async (_req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const [items, shortNames] = await Promise.all([
    GrnReceipt.find({ orgId, status: 'discrepancy' }).sort({ updatedAt: -1 }).limit(200).lean(),
    shortNameMap(orgId),
  ])
  res.json(items.map(it => ({ ...it, clientShortName: shortNames.get(it.clientGstin as string) ?? null })))
})

// #5: GRN reconciliation list — one row per per-PO GrnReceipt, paginated (25/page) with search by
// PO number / client. Each row carries dispatched (invoiced) value, GRN value, and the variance, so
// reconciliation has a persistent home (not just the ephemeral challan screen). Managers + operators.
router.get('/grn-list', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const PAGE_SIZE = 25
  const page = Math.max(1, Number(req.query.page) || 1)
  const q = String(req.query.q ?? '').trim()
  const filter: Record<string, unknown> = { orgId }
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ poNumber: rx }, { clientName: rx }, { clientGstin: rx }]
  }
  const total = await GrnReceipt.countDocuments(filter)
  const receipts = await GrnReceipt.find(filter).sort({ updatedAt: -1 })
    .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean()
  const rows = (receipts as any[]).map(r => ({
    _id: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName ?? null,
    status: r.status, grnCount: (r.grns as any[])?.length ?? 0,
    grnValue: r.reconciliation ? Number(r.reconciliation.totalReceivedValue) : null,
    dispatchedValue: r.reconciliation ? Number(r.reconciliation.totalInvoiced) : null,
    variance: r.reconciliation ? Number(r.reconciliation.totalValueVariance) : null,
    updatedAt: r.updatedAt,
  }))
  res.json({ rows, page, pageSize: PAGE_SIZE, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) })
})

// GRN overview — the full dispatched-PO universe (from buildDispatchHistory) LEFT-JOINed with each PO's
// GrnReceipt, so this one list surfaces BOTH received GRNs and POs still MISSING a GRN. Every dispatched
// member PO appears exactly once, classified as: missing (dispatched, no GRN yet), discrepancy (GRN in,
// values don't tie out), or reconciled (GRN in, ties out). Numbers come from ONE source (dispatch
// history) so dispatched/received/variance never drift; the GrnReceipt only supplies status + id (for the
// parse drill-down) + doc count. Returned unpaginated — the client filters/sorts/paginates for instant
// response (a few hundred POs). Managers + operators. Scoped to the caller's org.
router.get('/grn-overview', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  // from/to are epoch-ms bounds from the frontend's window preset (month/30d/90d/FY/custom); absent for
  // 'All'. Passed straight through to buildDispatchHistory so the page only ever fetches the window shown.
  const parseMs = (v: unknown): Date | undefined => {
    if (typeof v !== 'string' || !v) return undefined
    const ms = Number(v)
    const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined
    return d && !isNaN(d.getTime()) ? d : undefined
  }
  const from = parseMs(req.query.from)
  const to = parseMs(req.query.to)
  const [history, receipts, shortNameByGstin, org] = await Promise.all([
    buildDispatchHistory(orgId, from, to, { includeUndispatchedInWindow: true }),
    GrnReceipt.find({ orgId }).select('poNumber clientGstin status grns').lean(),
    shortNameMap(orgId),
    Organization.findOne({ slug: orgId }).select('company.gstin').lean() as Promise<any>,
  ])
  const orgGstin = org?.company?.gstin ?? null
  const key = (po: string, gstin: string) => `${po}|||${gstin}`
  const byPo = new Map((receipts as any[]).map(r => [key(r.poNumber, r.clientGstin), r]))
  // Lookups for the quality funnel in three bases (Units / Kg / ₹):
  //  • priceMap  (po|||sku → ₹/unit) + gstRateMap (po|||sku → %): PRIMARY from the PO ORDER — it prices
  //    every SKU regardless of which shipment (or whether) it dispatched in; a GRN can acknowledge a SKU
  //    that shipped on a different load, so pricing off one dispatch would miss it. Dispatch sell
  //    price/rate is a FALLBACK for a shipped-not-ordered SKU.
  //  • gramMap   (gstin|||sku → net grams/unit): from order lines, backfilled from the SKU master (ClientSkuMapping).
  //  • demandByPo(po|||gstin → ordered {units,kg,value}): the funnel's TOP — what the client ORDERED.
  // ₹ is GST-INCLUSIVE throughout (same taxSplit() math as dispatchedValue/receivedValue/MLOT) so every
  // money figure on this page ties to one convention — see grnReconcile.ts's lineValue().
  const allPos = [...new Set(history.map(h => h.poNumber))]
  const skuKey = (po: string, sku: string) => `${po}|||${sku}`
  const gramKey = (gstin: string, sku: string) => `${gstin}|||${sku}`
  const priceMap = new Map<string, number>()
  const gstRateMap = new Map<string, number>()
  const gramMap = new Map<string, number>()
  const demandByPo = new Map<string, { units: number; kg: number; value: number }>()
  const dispatchByPo = new Map<string, { units: number; kg: number }>()   // shipped units/kg per PO (value tile = h.dispatchedValue)
  if (allPos.length) {
    const drafts = await PoDraft.find({ orgId, 'sourcePos.poNumber': { $in: allPos }, status: { $ne: 'discarded' } })
      .select('clientGstin sourcePos.poNumber sourcePos.clientGstin sourcePos.lines.clientSku sourcePos.lines.qty sourcePos.lines.unitPrice sourcePos.lines.gstRate sourcePos.lines.packSizeGrams').lean()
    // Ordered qty per (PO, gstin, SKU) — kept so demand KG can be computed AFTER gramMap is fully built
    // (a line's own packSizeGrams is usually blank; the real weight comes from the SKU master below).
    const demandLines: { k: string; gstin: string; sku: string; qty: number }[] = []
    for (const d of drafts as any[]) {
      const draftGstin = d.clientGstin as string
      for (const sp of (d.sourcePos as any[] ?? [])) {
        const g = (sp.clientGstin as string) ?? draftGstin
        const mode = gstMode(g, orgGstin)
        const dm = demandByPo.get(key(sp.poNumber, g)) ?? { units: 0, kg: 0, value: 0 }
        for (const l of (sp.lines as any[] ?? [])) {
          const qty = Number(l.qty) || 0, price = Number(l.unitPrice) || 0, rate = Number(l.gstRate) || 0, grams = Number(l.packSizeGrams) || 0
          dm.units += qty; dm.value += lineValue(qty, price, rate, mode)
          if (price > 0 && !priceMap.has(skuKey(sp.poNumber, l.clientSku))) priceMap.set(skuKey(sp.poNumber, l.clientSku), price)
          if (rate > 0 && !gstRateMap.has(skuKey(sp.poNumber, l.clientSku))) gstRateMap.set(skuKey(sp.poNumber, l.clientSku), rate)
          if (grams > 0 && !gramMap.has(gramKey(g, l.clientSku))) gramMap.set(gramKey(g, l.clientSku), grams)
          demandLines.push({ k: key(sp.poNumber, g), gstin: g, sku: l.clientSku, qty })
        }
        demandByPo.set(key(sp.poNumber, g), dm)
      }
    }
    // SKU master fills a net weight for any SKU not present on an order line (e.g. a GRN SKU never ordered).
    const skus = await ClientSkuMapping.find({ orgId }).select('clientGstin clientSku packSizeGrams').lean()
    for (const s of skus as any[]) {
      const grams = Number(s.packSizeGrams) || 0
      if (grams > 0 && !gramMap.has(gramKey(s.clientGstin, s.clientSku))) gramMap.set(gramKey(s.clientGstin, s.clientSku), grams)
    }
    // Second pass: demand KG now that gramMap has the SKU-master weights.
    for (const dl of demandLines) {
      const kgPer = (gramMap.get(gramKey(dl.gstin, dl.sku)) ?? 0) / 1000
      if (kgPer) demandByPo.get(dl.k)!.kg += dl.qty * kgPer
    }
    // Dispatched challan lines for ALL POs in view — the DISPATCHED funnel tile (units/kg) plus the price/
    // rate fallback (a SKU shipped but not on the order). Lines are attributed per-line: a single-PO challan
    // credits its own PO; otherwise a line follows its job's single-PO poNumber (jobPo) — recovering legacy
    // multi-PO / untagged challans, matching services/dispatchAttribution.ts.
    const dispatchLines: { k: string; gstin: string; sku: string; units: number }[] = []
    const jobPoRows = await ProductionJob.find({ orgId, poNumber: { $in: allPos } }).select('_id poNumber').lean()
    const jobPo = new Map(jobPoRows.map((j: any) => [String(j._id), j.poNumber as string]))
    const allPosSet = new Set(allPos)
    const priced = await Challan.find({
      orgId, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] },
      $or: [{ poNumbers: { $in: allPos } }, { 'lines.jobId': { $in: jobPoRows.map((j: any) => j._id) } }],
    }).select('poNumbers clientGstin lines.clientSku lines.dispatchedUnits lines.unitSellPrice lines.gstRate lines.jobId').lean()
    for (const c of priced as any[]) {
      const pos = (c.poNumbers as string[] | undefined) ?? []
      const singleTaggedPo = pos.length === 1 ? pos[0] : null
      const gstin = c.clientGstin as string
      for (const l of (c.lines as any[] ?? [])) {
        const po = singleTaggedPo ?? jobPo.get(String(l.jobId))            // attribute this line to a PO
        if (!po || !allPosSet.has(po)) continue                            // unattributable / out-of-view → skip
        const dp = dispatchByPo.get(key(po, gstin)) ?? { units: 0, kg: 0 }
        const u = Number(l.dispatchedUnits) || 0, p = Number(l.unitSellPrice) || 0, rate = Number(l.gstRate) || 0
        dp.units += u
        if (p > 0 && !priceMap.has(skuKey(po, l.clientSku))) priceMap.set(skuKey(po, l.clientSku), p)   // fallback only
        if (rate > 0 && !gstRateMap.has(skuKey(po, l.clientSku))) gstRateMap.set(skuKey(po, l.clientSku), rate)   // fallback only
        dispatchLines.push({ k: key(po, gstin), gstin, sku: l.clientSku, units: u })
        dispatchByPo.set(key(po, gstin), dp)
      }
    }
    for (const dl of dispatchLines) {   // dispatched KG now that gramMap is complete
      const kgPer = (gramMap.get(gramKey(dl.gstin, dl.sku)) ?? 0) / 1000
      if (kgPer) dispatchByPo.get(dl.k)!.kg += dl.units * kgPer
    }
  }
  const round1 = (n: number) => Math.round(n * 10) / 10
  const trip = (o: { units: number; kg: number; value: number }) => ({ units: Math.round(o.units), kg: round1(o.kg), value: Math.round(o.value) })
  const rows = history.map(h => {
    const rec = byPo.get(key(h.poNumber, h.clientGstin))
    // GRN parsed lines → received (accepted+damaged+rejected) / damaged / rejected, each in Units / Kg / ₹.
    // Kg needs a pack weight and ₹ a price; a line missing either contributes 0 to THAT basis only — Units
    // is always complete. `acc` is the GRN-RECD total (the frontend derives ACCEPTED = recd − dmg − rej).
    const acc = { units: 0, kg: 0, value: 0 }, dmg = { units: 0, kg: 0, value: 0 }, rej = { units: 0, kg: 0, value: 0 }
    const mode = gstMode(h.clientGstin, orgGstin)
    if (rec) for (const g of (rec.grns as any[] ?? [])) for (const l of (g.parsedLines as any[] ?? [])) {
      const rq = Number(l.receivedQty) || 0, dq = Number(l.damagedQty) || 0, jq = Number(l.rejectedQty) || 0
      const price = priceMap.get(skuKey(h.poNumber, l.clientSku)) ?? 0
      const rate = gstRateMap.get(skuKey(h.poNumber, l.clientSku)) ?? 0
      const kgPer = (gramMap.get(gramKey(h.clientGstin, l.clientSku)) ?? 0) / 1000
      acc.units += rq; acc.kg += rq * kgPer; acc.value += lineValue(rq, price, rate, mode)
      dmg.units += dq; dmg.kg += dq * kgPer; dmg.value += lineValue(dq, price, rate, mode)
      rej.units += jq; rej.kg += jq * kgPer; rej.value += lineValue(jq, price, rate, mode)
    }
    const dRaw = demandByPo.get(key(h.poNumber, h.clientGstin)) ?? { units: 0, kg: 0, value: 0 }
    const shipRaw = dispatchByPo.get(key(h.poNumber, h.clientGstin)) ?? { units: 0, kg: 0 }
    // Columns use h.dispatchedValue / h.receivedValue (GST-INCLUSIVE, snapshot-aware for closed POs) — the
    // authoritative money figures shared with MLOT / AR / closeout. (Item 7 — making the ex-GST funnel tiles
    // tie out to these incl-GST columns — is a deliberate follow-up: it needs the tiles moved to incl-GST
    // AND the PO-ZERO snapshot path preserved, so it's not folded in here.)
    const variance = Math.round(h.dispatchedValue - (h.receivedValue ?? 0))
    // Status is derived so the badge can NEVER contradict the columns beside it. With NO GrnReceipt we
    // split by whether the PO has actually shipped: a recorded dispatch but no GRN back = awaiting_grn
    // (the chase list); nothing dispatched yet = awaiting_dispatch (not shipped, so no GRN is due). WITH a
    // GRN: its stored recon can read "reconciled" while acknowledging ₹0 (it reconciled before the dispatch
    // existed, tying 0-against-0) — so derive from the numbers: engine flagged a per-SKU gap OR received
    // value materially misses dispatched (>₹1) → discrepancy; else reconciled.
    const dispatched = h.dispatchedAt != null || h.dispatchedValue > 0
    const grnStatus: 'awaiting_dispatch' | 'awaiting_grn' | 'discrepancy' | 'reconciled' =
      !rec ? (dispatched ? 'awaiting_grn' : 'awaiting_dispatch')
        : (rec.status === 'discrepancy' || Math.abs(variance) > 1) ? 'discrepancy'
        : 'reconciled'
    return {
      poNumber: h.poNumber, clientGstin: h.clientGstin, clientName: h.clientName,
      draftId: h.draftId,
      clientShortName: shortNameByGstin.get(h.clientGstin) ?? null,
      poStatus: h.status, closeReason: h.closeReason,
      dispatchedValue: h.dispatchedValue,
      receivedValue: h.receivedValue,                 // null when no GRN
      variance,
      grnStatus,
      grnReceiptId: rec ? String(rec._id) : null,
      grnCount: rec ? (rec.grns as any[] ?? []).length : 0,
      demand: trip(dRaw), dispatched: trip({ ...shipRaw, value: h.dispatchedValue }),
      accepted: trip(acc), damaged: trip(dmg), rejected: trip(rej),
      poReceivedAt: h.poReceivedAt,
      mlotTotal: h.mlotTotal, mlotProvisional: h.mlotProvisional,
      dispatchedAt: h.dispatchedAt, dispatchTargetDate: h.dispatchTargetDate,
    }
  })
  const counts = {
    all: rows.length,
    awaiting_dispatch: rows.filter(r => r.grnStatus === 'awaiting_dispatch').length,
    awaiting_grn: rows.filter(r => r.grnStatus === 'awaiting_grn').length,
    discrepancy: rows.filter(r => r.grnStatus === 'discrepancy').length,
    reconciled: rows.filter(r => r.grnStatus === 'reconciled').length,
  }
  // SO Dispatch is shared with supervisor/ops_manager for the reconciliation workflow, but ₹ figures
  // (and MLOT, which is a pure money concept) stay plant_manager-only — same convention as
  // cashFlowStatement's redactIncome. Units/Kg stay intact so the non-money reconciliation work is unaffected.
  const money = hasRole(res, 'plant_manager')
  const zeroTrip = (t: { units: number; kg: number; value: number }) => ({ ...t, value: 0 })
  const outRows = money ? rows : rows.map(r => ({
    ...r, dispatchedValue: 0, receivedValue: r.receivedValue == null ? null : 0, variance: 0,
    mlotTotal: null, mlotProvisional: false,
    demand: zeroTrip(r.demand), dispatched: zeroTrip(r.dispatched), accepted: zeroTrip(r.accepted),
    damaged: zeroTrip(r.damaged), rejected: zeroTrip(r.rejected),
  }))
  res.json({ rows: outRows, counts, moneyAccess: money })
})

// Recognise a forgotten dispatch from its GRN: a GRN is in but our team never keyed the dispatch, so the
// PO reads received ₹0. This records the missing dispatch from the PO's order lines, books AR, re-reconciles
// the GRN, and closes the PO (see services/grnDispatchRecognition.ts for the guards + why it closes). A
// GRN back proves the goods shipped — the only precondition the action fires on. Manager-only (books
// revenue + AR). orgId/uid from the token; nothing trusted from the body but the PO key + optional invoice.
router.post('/grn-overview/record-dispatch', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = String(req.body?.poNumber ?? '').trim()
  const clientGstin = String(req.body?.clientGstin ?? '').trim()
  if (!poNumber || !clientGstin) return res.status(400).json({ error: 'bad_request' })
  const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : undefined
  let dispatchedAt: Date | undefined
  if (req.body?.dispatchedAt != null) {
    const d = new Date(req.body.dispatchedAt)
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'bad_dispatch_date' })
    if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'future_dispatch_date' })
    dispatchedAt = d
  }
  try {
    const r = await recognizeDispatchFromGrn(res.locals.orgId, poNumber, clientGstin, res.locals.uid, { externalInvoiceNo, dispatchedAt })
    if (!r.ok) return res.status(r.error === 'already_dispatched' || r.error === 'already_recognised' || r.error === 'po_closed' || r.error === 'has_production_job' ? 409 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[grn record-dispatch]', err)
    res.status(400).json({ error: 'record_dispatch_failed' })
  }
})

// GRN detail — every ingested GRN document on a per-PO receipt, with the lines parsed off each PDF
// (SKU / batch / received / damaged / rejected) plus its source PDF link, so an operator can open the
// original and cross-check that the parse is correct. Two segments (`/grn-list/:id`) so it never shadows
// or is shadowed by the single-segment `GET /:id`. Managers + operators. Scoped to the caller's org.
router.get('/grn-list/:id', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const r = await GrnReceipt.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!r) return res.status(404).json({ error: 'not_found' })
  res.json({
    _id: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName ?? null,
    status: r.status,
    grns: (r.grns as any[] ?? []).map(g => ({
      fileHash: g.fileHash, uploadedAt: g.uploadedAt, uploadedByName: g.uploadedByName ?? null,
      fileUrl: g.fileUrl ?? null, parsedPoNumber: g.parsedPoNumber ?? null,
      source: g.source ?? 'upload', sourceEmailFrom: g.sourceEmailFrom ?? null,
      parsedLines: (g.parsedLines as any[] ?? []).map(l => ({
        clientSku: l.clientSku, batchCode: l.batchCode ?? null, receivedQty: l.receivedQty,
        damagedQty: l.damagedQty ?? null, rejectedQty: l.rejectedQty ?? null,
      })),
    })),
    reconciliation: r.reconciliation ?? null,
  })
})

// Remove ONE ingested GRN document from a receipt (undo an accidental/duplicate commit), then re-reconcile
// the PO. Body: { fileHash }. If it was the last GRN the receipt is deleted and the PO reverts to
// 'dispatched'. Managers + operators; org-scoped inside removeGrnDoc.
router.post('/grn-list/:id/remove', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const fileHash = String(req.body?.fileHash ?? '').trim()
  if (!fileHash) return res.status(400).json({ error: 'file_hash_required' })
  try {
    const r = await removeGrnDoc(res.locals.orgId, String(req.params.id), fileHash)
    if (!r.ok) return res.status(r.error === 'not_found' || r.error === 'grn_not_found' ? 404 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[grn remove]', err)
    res.status(400).json({ error: 'grn_remove_failed' })
  }
})

// Re-point ONE already-filed GRN document to a different PO (undo a wrong-PO match without losing the
// parsed document/losing history via remove+reupload). Body: { fileHash, poNumber, clientGstin }.
// Managers + operators; org-scoped inside moveGrnDoc.
router.post('/grn-list/:id/move', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const fileHash = String(req.body?.fileHash ?? '').trim()
  const typedPoNumber = String(req.body?.poNumber ?? '').trim()
  const clientGstin = String(req.body?.clientGstin ?? '').trim()
  if (!fileHash || !typedPoNumber || !clientGstin) return res.status(400).json({ error: 'bad_request' })
  try {
    // Canonicalize the typed destination against the org's real POs — same guard as manual commit, so
    // "move" can't create the exact orphan-PO mistake it exists to fix.
    const poNumber = await resolvePoForClient(res.locals.orgId, clientGstin, typedPoNumber)
    if (!poNumber) return res.status(400).json({ error: 'po_not_found' })
    const r = await moveGrnDoc(res.locals.orgId, String(req.params.id), fileHash, poNumber, clientGstin)
    if (!r.ok) return res.status(r.error === 'not_found' || r.error === 'grn_not_found' ? 404 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[grn move]', err)
    res.status(400).json({ error: 'grn_move_failed' })
  }
})

// Batch finalize: validate both caps (per-PO over-ordered, per-SKU over-packed) across a batch of DRAFT
// challans (one per member PO of a run), dispatch each (invoice no, gstMode, FG effects, cumulative job
// flip, task completion), and — if close — close each distinct member PO. Declared BEFORE /:id routes
// so Express doesn't capture "finalize" as an :id.
router.post('/finalize', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const ids = Array.isArray(req.body?.challanIds) ? req.body.challanIds.map(String) : []
  const close = req.body?.close === true
  // Selective per-PO close: close only these member POs after dispatch (the Review page's per-PO
  // "fully shipped" checkboxes). `close: true` still closes the whole batch (kept for compatibility).
  const closeSet = Array.isArray(req.body?.closePoNumbers) ? new Set(req.body.closePoNumbers.map(String)) : null
  // Optional back-dated dispatch: managers entering records late. Accept a date, reject a clearly
  // future one (tolerate today's date regardless of timezone), else default to now.
  let dispatchedAt = new Date()
  if (req.body?.dispatchedAt != null) {
    const d = new Date(req.body.dispatchedAt)
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'bad_dispatch_date' })
    if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'future_dispatch_date' })
    dispatchedAt = d
  }
  if (!ids.length) return res.status(400).json({ error: 'no_challans' })
  // Invoice number is REQUIRED: it's the reference customers/accounts use to match a receivable to a
  // payment on the Cash Flow page. Fail fast before touching any challan.
  const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : ''
  if (!externalInvoiceNo) return res.status(400).json({ error: 'invoice_required' })
  const challans = await Challan.find({ _id: { $in: ids }, orgId, status: 'draft' })
  if (challans.length !== ids.length) return res.status(404).json({ error: 'not_found' })

  // Reject if any target member PO is already closed.
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    if (po && await isPoClosed(orgId, po, c.get('clientGstin'))) return res.status(409).json({ error: 'po_closed', poNumber: po })
  }

  // Build validation entries (both caps).
  // filter(Boolean): skip job-less GRN-recognized lines (jobId: null) so "null" never reaches the ObjectId cast.
  const jobIds = [...new Set(challans.flatMap(c => (c.get('lines') as any[]).map(l => l.jobId).filter(Boolean).map(String)))]
  const jobs = await ProductionJob.find({ orgId, _id: { $in: jobIds } }).select('packedUnits').lean()
  // The production cap uses whichever is HIGHER: job.packedUnits (the terminal-task snapshot) or the
  // live PackTally sum. A job dispatched via the per-PO detail page's live suggestion (decision #10)
  // may not have completed its terminal task yet, so packedUnits alone would wrongly cap it at 0/stale
  // — for an already-done job the two numbers are equal (packedUnits IS that sum), so this is a no-op there.
  const liveTallies = jobIds.length
    ? await PackTally.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId count').lean()
    : []
  const liveByJob = new Map<string, number>()
  for (const t of liveTallies) { const k = String(t.jobId); liveByJob.set(k, (liveByJob.get(k) ?? 0) + (Number(t.count) || 0)) }
  const packedByJob = new Map(jobs.map(j => [String(j._id), Math.max(Number(j.packedUnits) || 0, liveByJob.get(String(j._id)) ?? 0)]))
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobIds)
  const entries: any[] = []
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    const clientGstin = c.get('clientGstin') as string
    const draft = po ? await draftForMemberPo(orgId, po, clientGstin) : null
    const ordered = draft ? orderedForPoBySku(draft, po) : new Map<string, number>()
    const dispToPo = po ? await dispatchedToPo(orgId, po, clientGstin) : new Map<string, number>()
    for (const l of (c.get('lines') as any[])) {
      const entered = Number(l.dispatchedUnits) || 0
      const remainingOrdered = (ordered.get(l.clientSku) ?? Infinity) - (dispToPo.get(l.clientSku) ?? 0)
      const remainingPacked = (packedByJob.get(String(l.jobId)) ?? Infinity) - (alreadyByJob.get(String(l.jobId)) ?? 0)
      entries.push({ jobId: String(l.jobId), poNumber: po, clientSku: l.clientSku, entered, remainingOrdered, remainingPacked })
    }
  }
  const v = validateDispatchLines(entries)
  if (!v.ok) return res.status(409).json({ error: 'validation', violations: v.violations })

  // Pricing gate: check EVERY challan in the batch before mutating ANY of them, so a later challan
  // missing pricing can't 400 after an earlier one has already been dispatched (non-atomic partial
  // dispatch). Reuses the in-memory `challans` array — no extra DB query.
  const missingSkus = new Set<string>()
  for (const c of challans) {
    for (const l of (c.get('lines') as any[])) {
      if (l.unitSellPrice == null || l.gstRate == null || !l.hsn) missingSkus.add(l.clientSku)
    }
  }
  if (missingSkus.size) return res.status(400).json({ error: 'pricing_missing', skus: [...missingSkus] })

  // Dispatch each challan.
  const org = await Organization.findOne({ slug: orgId })
  const orgGstin = org?.get('company')?.gstin
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined
  for (const c of challans) {
    // Dispatch is bookkeeping-only now — no GST invoice is issued, so no invoiceNo is assigned. The
    // required externalInvoiceNo is the customer/accounting reference used to reconcile the receivable.
    c.set({ gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched', dispatchedBy: res.locals.uid, dispatchedAt,
            externalInvoiceNo, ...(ewayBillNo ? { ewayBillNo } : {}) })
    await c.save()
    // AR: a dispatched challan becomes an open receivable (due = dispatch date + client terms).
    try { await upsertReceivableForChallan(orgId, c.toObject()) } catch (e) { console.error('[ar gen] non-fatal:', e) }
    for (const l of (c.get('lines') as any[])) {
      try { await recordDispatch(orgId, l.jobId, Number(l.dispatchedUnits) || 0, c._id, res.locals.uid, dispatchedAt) } catch (e) { console.error('[recordDispatch] non-fatal:', e) }
      await refreshJobDispatchState(orgId, String(l.jobId))
      try { await completeDispatchTask(orgId, String(l.jobId), res.locals.uid) } catch (e) { console.error('[completeDispatchTask] non-fatal:', e) }
    }
  }

  // Re-reconcile any GRN already on a PO we just dispatched — a GRN auto-filed from email before this
  // dispatch was recorded reconciled against nothing; now the dispatch exists, recompute it. BEFORE the
  // close block so closeMemberPo snapshots the corrected received value. No-op for POs with no GRN.
  for (const kv of new Set(challans.map(c => `${((c.get('poNumbers') as string[]) ?? [])[0]}|||${c.get('clientGstin')}`))) {
    const [po, g] = kv.split('|||')
    if (!po) continue
    try { await reReconcilePoGrn(orgId, po, g) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  }

  // Close the whole batch (close:true) or just the selected member POs (closePoNumbers).
  let closedCount = 0
  if (close || closeSet) {
    const seen = new Set<string>()
    for (const c of challans) {
      const po = ((c.get('poNumbers') as string[]) ?? [])[0]; const g = c.get('clientGstin') as string
      if (!po) continue
      if (!close && closeSet && !closeSet.has(po)) continue
      const key = `${po}|${g}`; if (seen.has(key)) continue; seen.add(key)
      const draft = await draftForMemberPo(orgId, po, g)
      if (draft) { await closeMemberPo(orgId, String(draft._id), po, g, res.locals.uid); closedCount++ }
    }
  }
  // Auto-spawn makeup CHILD jobs for the un-produced remainder of any dispatched job whose PO was
  // NOT closed in this finalize. Checking "close" (whole batch or per-PO) means "accept the short",
  // so those are skipped. spawnRemainderJob no-ops when there's no shortfall or a makeup already
  // exists, so calling it for every dispatched job is safe. Runs BEFORE maybeCompletePo so the new
  // pending child keeps the PO open (an un-fulfilled order must not auto-close).
  const closedPoSet: Set<string> = close
    ? new Set(challans.map(c => ((c.get('poNumbers') as string[]) ?? [])[0]).filter(Boolean))
    : (closeSet as Set<string> | null) ?? new Set<string>()
  const makeupSeen = new Set<string>()
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    if (po && closedPoSet.has(po)) continue // PO is being closed short — no makeup
    for (const l of (c.get('lines') as any[])) {
      const jid = String(l.jobId)
      if (makeupSeen.has(jid)) continue
      makeupSeen.add(jid)
      try { await spawnRemainderJob(orgId, jid, res.locals.uid) } catch (e) { console.error('[auto makeup] non-fatal:', e) }
    }
  }

  // Auto-close a PO once ALL its jobs are fully dispatched (reason all_dispatched). Guarded on
  // status:'created', so it skips POs just closed above / already completed, and never touches an
  // open-but-not-fully-dispatched PO (which stays open for late records — expiry no longer closes it).
  for (const jobId of jobIds) {
    try { await maybeCompletePo(orgId, jobId) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  }
  // AR: after any close (explicit or auto), net each touched PO's receivable down to its GRN value.
  // Self-gates on closed+GRN, so calling it for every PO in the batch is safe (no-op otherwise).
  for (const kv of new Set(challans.map(c => `${((c.get('poNumbers') as string[]) ?? [])[0]}|||${c.get('clientGstin')}`))) {
    const [po, g] = kv.split('|||')
    if (!po) continue
    try { await reconcileReceivableCreditForPo(orgId, po, g) } catch (e) { console.error('[ar credit] non-fatal:', e) }
  }
  res.json({ ok: true, dispatched: challans.length, closed: closedCount })
})

// Per-PO dispatch detail (spec §2): every SKU line attributed to this PO, with a live-PackTally
// "ship now" suggestion capped at what's actually still owed — reads real-time progress instead of
// waiting for the packing task to be marked done (the thing that made a mostly-packed PO invisible).
router.get('/po-dispatch-lines', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = String(req.query.poNumber ?? '').trim()
  const clientGstin = String(req.query.clientGstin ?? '').trim()
  if (!poNumber || !clientGstin) return res.status(400).json({ error: 'missing_params' })
  try {
    const detail = await getPoDispatchLines(res.locals.orgId, poNumber, clientGstin)
    res.json(detail)
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'po_not_found') return res.status(404).json({ error: 'po_not_found' })
    console.error('[po-dispatch-lines]', err)
    res.status(400).json({ error: 'po_dispatch_lines_failed' })
  }
})

// Create ONE draft challan for this PO with the operator's own "ship now" quantities (not defaulted
// from job.packedUnits) — the detail page's single consolidated dispatch (decision #9). The caller
// finalizes it immediately after via the existing POST /finalize, unchanged — this only replaces how
// the DRAFT gets its line quantities, everything downstream (validation, AR, FG debit, auto-close,
// makeup) is the same already-correct path every other dispatch surface uses.
router.post('/po-draft', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const inLines = Array.isArray(req.body?.lines) ? req.body.lines : []
  if (!poNumber || !clientGstin || !inLines.length) return res.status(400).json({ error: 'invalid_value' })
  try {
    if (await isPoClosed(orgId, poNumber, clientGstin)) return res.status(409).json({ error: 'po_closed' })
    const { header, lines } = await getPoDispatchLines(orgId, poNumber, clientGstin)
    const byJob = new Map(lines.map(l => [l.jobId, l]))
    const wanted = new Map<string, number>(inLines.map((l: any) => [String(l.jobId), Number(l.units) || 0]).filter((x: [string, number]) => x[1] > 0))
    if (!wanted.size) return res.status(400).json({ error: 'nothing_to_dispatch' })
    const challanLines: any[] = []
    for (const [jobId, units] of wanted) {
      const line = byJob.get(jobId)
      if (!line) return res.status(400).json({ error: 'job_not_on_po', jobId })
      // The operator's own upper bound is what's actually owed — never let a typo ship more than the
      // PO ordered (the SAME per-line cap /finalize re-checks at commit; enforced here too so the
      // draft itself is never created wrong).
      if (units > line.remainingUnits + 1e-6) {
        return res.status(409).json({ error: 'exceeds_remaining', jobId, clientSku: line.clientSku, remainingUnits: line.remainingUnits, entered: units })
      }
      challanLines.push({
        jobId, clientSku: line.clientSku, productLabel: line.productLabel, batchCode: line.batchCode,
        packSizeGrams: line.packSizeGrams, dispatchedUnits: units,
        dispatchedWeightKg: line.packSizeGrams ? (units * line.packSizeGrams) / 1000 : undefined,
        unitSellPrice: line.unitSellPrice, hsn: line.hsn, gstRate: line.gstRate, coo: line.coo,
      })
    }
    const challan = await Challan.create({
      orgId, clientGstin, clientName: header.clientName, poNumbers: [poNumber],
      challanNo: await assignChallanNo(orgId), lines: challanLines, createdBy: res.locals.uid,
    })
    res.json(challan)
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'po_not_found') return res.status(404).json({ error: 'po_not_found' })
    console.error('[po-draft]', err)
    res.status(400).json({ error: 'po_draft_failed' })
  }
})

// Per-PO dispatch events for History expansion.
router.get('/by-po', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = String(req.query.poNumber ?? '')
  const clientGstin = String(req.query.clientGstin ?? '')
  if (!poNumber) return res.status(400).json({ error: 'po_required' })
  const challans = await Challan.find({ orgId, poNumbers: poNumber, ...(clientGstin ? { clientGstin } : {}),
    status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }).sort({ dispatchedAt: -1, createdAt: -1 }).lean()
  // Per-challan received/GRN is retired — reconciliation is PO-level now (on GrnReceipt, shown on the
  // parent PO row). These child rows carry only the per-dispatch shipped value + date.
  const dispatches = challans.map((c: any) => ({
    challanId: String(c._id), challanNo: c.challanNo ?? null, invoiceNo: c.invoiceNo ?? null,
    dispatchedValue: (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0) * (Number(l.unitSellPrice) || 0), 0),
    dispatchedAt: c.dispatchedAt ?? c.createdAt ?? null,
  }))
  res.json({ dispatches })
})

// Standalone per-PO close (no dispatch required): the shared primitive the Review page and the
// Dispatch History page call to close a single member PO. Thin wrapper over closeMemberPo — writes
// the PO's PoCloseout snapshot, cancels its leftover single-PO open jobs, and completes the run when
// all member POs are closed. Declared BEFORE /:id so "close-po" isn't parsed as an :id.
router.post('/close-po', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!poNumber) return res.status(400).json({ error: 'po_required' })
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  if (await isPoClosed(orgId, poNumber, clientGstin)) return res.status(409).json({ error: 'po_closed', poNumber })
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) return res.status(404).json({ error: 'not_found' })
  await closeMemberPo(orgId, String(draft._id), poNumber, clientGstin, res.locals.uid, new Date(), reason)
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }
  res.json({ ok: true })
})

// One challan.
router.get('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const shortNames = await shortNameMap(res.locals.orgId)
  res.json({ ...c.toObject(), clientShortName: shortNames.get(c.get('clientGstin') as string) ?? null })
})

// Edit a draft: per-line dispatched qty and inline price fallback (PO-less jobs).
router.patch('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'draft' })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const b = req.body ?? {}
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
// deprecated: superseded by POST /finalize; no UI caller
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
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined
  const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : undefined
  c.set({ gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched',
          dispatchedBy: res.locals.uid, dispatchedAt: new Date(),
          ...(ewayBillNo ? { ewayBillNo } : {}), ...(externalInvoiceNo ? { externalInvoiceNo } : {}) })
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
    try { await maybeCompletePo(orgId, String(ln.jobId)) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  }
  // Re-reconcile a GRN filed before this dispatch was recorded (no-op if none). See finalize + reReconcilePoGrn.
  for (const po of new Set(((c.get('poNumbers') as string[]) ?? []))) {
    try { await reReconcilePoGrn(orgId, po, c.get('clientGstin') as string) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  }
  res.json(c)
})

// Delete a draft challan (discard from UI).
router.delete('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') !== 'draft') return res.status(409).json({ error: 'not_draft' })
  await c.deleteOne()
  res.json({ ok: true })
})

export default router
