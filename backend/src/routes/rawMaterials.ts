import { Router } from 'express'
import RawMaterial from '../models/RawMaterial'
import { requireAuth, hasRole } from '../middleware/auth'
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
import GrainLot from '../models/GrainLot'
import RawMaterialLedger from '../models/RawMaterialLedger'
import ProductConfig from '../models/ProductConfig'
import { evaluateStatus, suggestOrderQty, groupLowByVendor } from '../services/materials'
import { onHandByRawMaterial, onHandByRawLot } from '../services/ledgerOnHand'
import { recordInwarding, closeLot, disposeQuarantine } from '../services/rawInwarding'
import { parseExpiryDate as parseExpiry } from '../services/expiry'
import { varietyCode, assignLotId } from '../services/shortId'
import { parseInspectionPhotos, parseLabReports } from '../services/photos'
import { ADJUST_REASON_SET, ADJUST_REASON_LABELS, AdjustReason } from '../config/adjustReasons'
import { listPosByKind, submitPoByKind, approvePoByKind, rejectPoByKind, isApprover, parsePoLines, receiptStamp, parseReceiptPhotos, receiptPhotoEntries, lastLinePrices, restCreatedPo, autoCloseStamp, closePoShort, correctPoPrices, PRICE_CORRECT_CODE } from '../services/materialPoLifecycle'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { notifyPoEvent } from '../services/email'
import { markPayableDueForPo } from '../services/accountEntries'
import { grainInspectionSweep, grainInspectionSweepAllOrgs } from '../services/grainInspectionSweep'
import { parametersForStage } from '../constants/qualityParameters'
import { reverseReceipt } from '../services/receiptReversal'

// Stock, recipes and MIS costing all run per kg (a litre counts as a kg), so a material's unit is kg or L
// only — a price per gram read as per kg costs 1000× too low. Case/spelling variants fold to the canonical
// value; anything else (g, ml, pcs…) → null → 400 invalid_unit.
export function canonicalUnit(u: unknown): 'kg' | 'L' | null {
  const s = String(u ?? '').trim()
  if (!s || /^kg$/i.test(s)) return 'kg'
  if (/^(l|ltr|litre|liter)$/i.test(s)) return 'L'
  return null
}

const router = Router()

// The numeric parameters a grain inward inspection may carry a reading for — the allowlist for the
// readings bag, so the client can never write a key that isn't a known quality parameter.
const GRAIN_READING_KEYS = new Set(parametersForStage('grain_inspection').map(p => p.key))
// Qualitative visual checks captured on the inward inspection (present vs none).
const GRAIN_VISUAL_KEYS = new Set(['colour', 'appearance', 'liveInsects', 'mould', 'webbing', 'sizeUniformity'])
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'quality_manager']
// Floor production roles consume from raw-material lots in their task forms (e.g. a packer running a
// blend picks additive/repack lots). They must be able to READ stock + lots, or the form sees nothing
// and every ingredient falsely reads "no lot in stock". Money fields are stripped for these callers.
// Exported: other floor-facing read routes over raw/grain lots (e.g. routes/production.ts's grain
// picker) reuse this exact list rather than growing a second copy that could drift out of sync.
export const FLOOR_READ_ROLES = [...READ_ROLES, 'packer', 'siever', 'miller']
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor', 'quality_manager']

router.get('/', requireAuth, async (req, res) => {
  if (!FLOOR_READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const canSeeCost = READ_ROLES.some(r => hasRole(res, r))
  try {
    const orgId = res.locals.orgId
    // Additives are surfaced under Intermediate Goods, not Raw. Callers pass ?category=additive to get
    // ONLY additives (the intermediate view), or ?exclude=additive for everything else (the raw view).
    const matFilter: Record<string, unknown> = { orgId, active: true }
    const onlyCat = String(req.query.category || '')
    const exclude = String(req.query.exclude || '')
    if (onlyCat) matFilter.category = onlyCat
    else if (exclude) matFilter.category = { $ne: exclude }
    const [materials, onHand] = await Promise.all([
      RawMaterial.find(matFilter).sort({ name: 1 }).lean(),
      onHandByRawMaterial(orgId),
    ])
    const items = materials.map((m: any) => {
      const oh = onHand[String(m._id)] ?? 0
      const base = { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold, m.redThreshold) }
      if (!canSeeCost) { delete base.unitCost; delete base.hsn; delete base.gstRate }
      return base
    })
    res.json({ items })
  } catch (err) {
    console.error('[raw-materials get]', err)
    res.status(400).json({ error: 'raw_materials_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    if (!String(b.name || '').trim() || !String(b.varietyKey || '').trim())
      return res.status(400).json({ error: 'invalid_value' })
    // One material per variety key across ALL categories — the Raw and Intermediate pages each only see their
    // own half, so the page's own duplicate check can't catch a key already filed on the other page.
    const unit = canonicalUnit(b.unit)
    if (!unit) return res.status(400).json({ error: 'invalid_unit' })
    if (await RawMaterial.exists({ orgId: res.locals.orgId, varietyKey: String(b.varietyKey).trim() }))
      return res.status(409).json({ error: 'variety_key_exists' })
    const m = await RawMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: String(b.name).trim(), varietyKey: String(b.varietyKey).trim(),
      category: b.category, unit,
      unitCost: b.unitCost != null ? Number(b.unitCost) : undefined,
      hsn: b.hsn || undefined, gstRate: b.gstRate != null ? Number(b.gstRate) : undefined,
      countryOfOrigin: b.countryOfOrigin || undefined,
      preferredVendorId: b.preferredVendorId || undefined,
      parLevel: Number(b.parLevel) || 0, amberThreshold: Number(b.amberThreshold) || 0,
      redThreshold: Number(b.redThreshold) || 0, orderMultiple: Number(b.orderMultiple) || 1,
      leadTimeDays: Number(b.leadTimeDays) || 0,
      shelfLifeDays: b.shelfLifeDays != null && b.shelfLifeDays !== '' ? Number(b.shelfLifeDays) : undefined,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[raw-materials create]', err)
    res.status(400).json({ error: 'raw_materials_create_failed' })
  }
})

// Forward trace: given a lotId, return the lot + every job that consumed from it.
// Declared before /:id to avoid route-shadowing by the PATCH below.
router.get('/trace/lot/:lotId', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const { lotId } = req.params
    const lot = await GrainLot.findOne({ orgId, lotId }).lean()
    if (!lot) return res.status(404).json({ error: 'not_found' })
    const consumptionRows = await RawMaterialLedger.find({ orgId, lotId, reason: 'consumption' })
      .select('jobId delta createdAt').lean()
    const consumedBy = consumptionRows.map(r => ({
      jobId: r.jobId,
      qty: -r.delta,
      at: r.createdAt,
    }))
    res.json({
      lotId: lot.lotId,
      rawMaterialId: lot.rawMaterialId,
      supplierBatchRef: lot.supplierBatchRef,
      status: lot.status,
      consumedBy,
    })
  } catch (err) {
    console.error('[raw trace lot]', err)
    res.status(400).json({ error: 'raw_trace_lot_failed' })
  }
})

// Backward trace: given a supplier batch ref, find matching GrainLot(s) then their consumption.
// Declared before /:id to avoid route-shadowing.
router.get('/trace/batch/:batchCode', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const { batchCode } = req.params
    const lots = await GrainLot.find({ orgId, supplierBatchRef: batchCode }).lean()
    if (lots.length === 0) return res.status(404).json({ error: 'not_found' })
    const lotIds = lots.map(l => l.lotId)
    const allConsumption = await RawMaterialLedger.find({
      orgId, lotId: { $in: lotIds }, reason: 'consumption',
    }).select('lotId jobId delta createdAt').lean()
    const byLotId = new Map<string, typeof allConsumption>()
    for (const row of allConsumption) {
      const existing = byLotId.get(row.lotId) ?? []
      existing.push(row)
      byLotId.set(row.lotId, existing)
    }
    const lotsWithConsumption = lots.map(l => ({
      lotId: l.lotId,
      rawMaterialId: l.rawMaterialId,
      status: l.status,
      consumedBy: (byLotId.get(l.lotId) ?? []).map(r => ({
        jobId: r.jobId,
        qty: -r.delta,
        at: r.createdAt,
      })),
    }))
    res.json({ batchCode, lots: lotsWithConsumption })
  } catch (err) {
    console.error('[raw trace batch]', err)
    res.status(400).json({ error: 'raw_trace_batch_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    const set: Record<string, unknown> = {}
    for (const k of ['name', 'varietyKey']) {
      if (b[k] != null) {
        const trimmed = String(b[k]).trim()
        if (!trimmed) return res.status(400).json({ error: 'invalid_value' })
        set[k] = trimmed
      }
    }
    for (const k of ['category', 'hsn', 'countryOfOrigin'])
      if (b[k] != null) set[k] = b[k]
    if (b.unit != null) {
      const unit = canonicalUnit(b.unit)
      if (!unit) return res.status(400).json({ error: 'invalid_unit' })
      set.unit = unit
    }
    for (const k of ['unitCost', 'gstRate', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'])
      if (b[k] != null) set[k] = Number(b[k])
    if (b.preferredVendorId !== undefined) set.preferredVendorId = b.preferredVendorId || undefined
    // shelfLifeDays is optional (no default) — empty clears it (via $unset), else a positive number.
    const unset: Record<string, unknown> = {}
    if (b.shelfLifeDays !== undefined) {
      if (b.shelfLifeDays === '' || b.shelfLifeDays === null) {
        unset.shelfLifeDays = ''
      } else {
        const d = Number(b.shelfLifeDays)
        if (!Number.isFinite(d) || d <= 0) return res.status(400).json({ error: 'invalid_value' })
        set.shelfLifeDays = d
      }
    }
    if (b.active !== undefined) set.active = !!b.active
    const update: Record<string, unknown> = { $set: set }
    if (Object.keys(unset).length) update.$unset = unset
    const r = await RawMaterial.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, update)
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw-materials patch]', err)
    res.status(400).json({ error: 'raw_materials_update_failed' })
  }
})

// Auto-suggest draft raw-material POs: for every active raw material below par with a preferred
// vendor, suggest a reorder qty and group into one draft PO per vendor. Mirrors /materials/po/draft.
router.post('/po/draft', requireAuth, async (_req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, onHand] = await Promise.all([
      RawMaterial.find({ orgId, active: true, category: 'grain', preferredVendorId: { $ne: null } }).lean(),
      onHandByRawMaterial(orgId),
    ])
    const low = materials.map(m => ({
      materialId: String(m._id), vendorId: String(m.preferredVendorId),
      qty: suggestOrderQty(m.parLevel ?? 0, onHand[String(m._id)] ?? 0, m.orderMultiple ?? 1),
    })).filter(x => x.qty > 0)
    const grouped = groupLowByVendor(low)
    // Seed the estimated cost from each material's standard cost so low-stock drafts arrive pre-priced.
    const costOf = new Map(materials.map(m => [String(m._id), m.unitCost]))
    const created: string[] = []
    let seq = 0
    for (const [vendorId, lines] of Object.entries(grouped)) {
      const po = await MaterialPO.create({
        orgId, vendorId, kind: 'raw', createdBy: res.locals.uid, createdByName: res.locals.displayName || '', status: 'draft',
        poNumber: `RM-${Date.now()}-${++seq}`,
        lines: lines.map(l => ({ materialId: l.materialId, qtyOrdered: l.qty,
          ...(Number(costOf.get(l.materialId)) > 0 ? { estUnitCost: Number(costOf.get(l.materialId)) } : {}) })),
      })
      created.push(String(po._id))
    }
    res.json({ created })
  } catch (err) {
    console.error('[raw po draft]', err)
    res.status(400).json({ error: 'raw_po_draft_failed' })
  }
})

// Raise a draft raw-material PO for explicitly chosen lines. One vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const lines = parsePoLines(req.body?.lines)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    // Raw POs are grain-only; additives + repack items reorder via the Intermediate Goods PO flow.
    const found = await RawMaterial.find({ _id: { $in: lines.map(l => l.materialId) }, orgId, category: 'grain' }).select('_id').lean()
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some(l => !ok.has(l.materialId)))
      return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'raw', createdBy: res.locals.uid,
      createdByName: res.locals.displayName || '', status: 'draft', poNumber: `RM-${Date.now()}`, lines })
    const status = await restCreatedPo(res, po)
    res.json({ id: po._id, status })
  } catch (err) {
    console.error('[raw po adhoc]', err)
    res.status(400).json({ error: 'raw_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const [pos, lastPrices] = await Promise.all([
      listPosByKind(res, 'raw', req.query.from as string, req.query.to as string),
      lastLinePrices(res.locals.orgId, 'raw'),
    ])
    res.json({ pos, lastPrices })
  } catch (err) {
    console.error('[raw po list]', err)
    res.status(400).json({ error: 'raw_po_list_failed' })
  }
})

// Delete a raw material. Hard-deletes only when nothing references it (stock ledger, grain lots, a
// product recipe, or a PO line); otherwise deactivates it so that history/recipes stay intact.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const id = req.params.id
    const orgId = res.locals.orgId
    const mat = await RawMaterial.findOne({ _id: id, orgId })
    if (!mat) return res.status(404).json({ error: 'not_found' })
    const [ledger, lots, cfgs, pos] = await Promise.all([
      RawMaterialLedger.countDocuments({ orgId, rawMaterialId: id }),
      GrainLot.countDocuments({ orgId, rawMaterialId: id }),
      ProductConfig.countDocuments({ orgId, $or: [{ rawMaterialId: id }, { 'milledRecipe.rawMaterialId': id }, { 'blendRecipe.ref': String(id) }] }),
      MaterialPO.countDocuments({ orgId, 'lines.materialId': id }),
    ])
    if (ledger + lots + cfgs + pos === 0) {
      await RawMaterial.deleteOne({ _id: id, orgId })
      return res.json({ ok: true, deleted: true })
    }
    mat.set('active', false)
    await mat.save()
    res.json({ ok: true, deleted: false, deactivated: true, refs: { ledger, lots, recipes: cfgs, pos } })
  } catch (err) {
    console.error('[raw-materials delete]', err)
    res.status(400).json({ error: 'raw_materials_delete_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'raw' })
    const status = po?.get('status')
    if (!po || (status !== 'draft' && status !== 'pending_approval')) return res.status(409).json({ error: 'raw_po_locked' })
    if (status === 'pending_approval' && !isApprover(res)) return res.status(403).json({ error: 'forbidden' })
    if (Array.isArray(req.body.lines)) {
      const lines = parsePoLines(req.body.lines)
      // IDOR guard: every line must reference a RawMaterial in the caller's org — a PATCH must not
      // be able to inject another tenant's materialId (which the PDF would then resolve + disclose).
      const found = await RawMaterial.find({ _id: { $in: lines.map(l => l.materialId) }, orgId: res.locals.orgId, category: 'grain' }).select('_id').lean()
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw po patch]', err)
    res.status(400).json({ error: 'raw_po_update_failed' })
  }
})

// Submit a draft: approver approves outright; anyone else parks in pending_approval + gets the message.
router.post('/po/:id/submit', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await submitPoByKind(res, 'raw', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'raw_po_not_submittable' })
    res.json(r)
  } catch (err) {
    console.error('[raw po submit]', err)
    res.status(400).json({ error: 'raw_po_submit_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await approvePoByKind(res, 'raw', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'raw_po_not_approvable' })
    res.json(r)
  } catch (err) {
    console.error('[raw po approve]', err)
    res.status(400).json({ error: 'raw_po_approve_failed' })
  }
})

// Correct the ₹/unit on an approved-or-later PO. Quantities are frozen once a PO is approved and a
// wrong one is caught on the floor anyway — but a fat-fingered PRICE only surfaces when the ₹ lands on
// the Payables page, long after every edit path has shut. This reopens that one field: it rewrites the
// line prices, the cost stamped on any lots they minted, and the payable's amount. Nothing else moves —
// no status change, no reopening, no un-settling. Approvers only; it restates what the business owes.
router.post('/po/:id/prices', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await correctPoPrices(res, 'raw', req.params.id, req.body?.prices)
    if ('error' in r) return res.status(PRICE_CORRECT_CODE[r.error]).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[raw po prices]', err)
    res.status(400).json({ error: 'raw_po_price_correct_failed' })
  }
})

// Receive goods against an approved raw PO. Each received line is inwarded (creates a lot + ledger
// row) and advances the PO's qtyReceived/status via recordInwarding's PO-linking. Managers only.
router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'raw' })
    if (!po) return res.status(409).json({ error: 'raw_po_not_receivable' })

    // (a) Idempotency: a repeat receive with a token we've already applied is a no-op. This must run
    // BEFORE the status gate below — a fully-received PO flips to status 'received', which would
    // otherwise 409 a legitimate retry (double-click / network retry) before we ever inspect the token.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    if (!['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'raw_po_not_receivable' })

    const photos = parseReceiptPhotos(req.body)
    if (photos.length === 0) return res.status(400).json({ error: 'receipt_photo_required' })
    const lines = po.get('lines') as any[]
    const valid = (Array.isArray(req.body?.received) ? req.body.received : [])
      .map((r: any) => ({ index: Number(r.index), qty: Math.max(0, Number(r.qty) || 0),
        cost: r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0 ? Number(r.cost) : undefined }))
      .filter((r: { index: number; qty: number }) => r.qty > 0 && lines[r.index])
    if (valid.length === 0) return res.status(400).json({ error: 'invalid_value' })

    // (b) Soft over-receipt gate: 409 unless the caller confirmed the over-ship.
    const received: Record<number, number> = {}
    for (const r of valid) received[r.index] = (received[r.index] ?? 0) + r.qty
    const overLines = overReceiptBlocked(
      lines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })

    // Inward each line; collect the minted lot ids so the receipt is self-describing/reversible.
    const receiptLines: { index: number; materialId: any; qty: number; unitCost?: number }[] = []
    const lotIds: any[] = []
    for (const r of valid) {
      // Lot cost = what THIS lot actually cost. The receiver's entered price wins (prices vary between
      // purchases); absent that, fall back to the PO's own approved line price — approval hard-gates on
      // allLinesPriced, so an approved PO always has one. Never the RawMaterial master price here: that
      // is a catalog estimate, not what was paid, and silently baking it into a lot hides real drift.
      const line = lines[r.index]
      const poPrice = Number(line.unitCost ?? line.estUnitCost)
      const lotCost = r.cost ?? (Number.isFinite(poPrice) && poPrice > 0 ? poPrice : undefined)
      // HACCP: received grain lands QUARANTINED (no on-hand) until an incoming-goods inspection records
      // its moisture/foreign-matter reading and releases it. The PO line still advances (physical receipt).
      const inw = await recordInwarding({ orgId, createdBy: res.locals.uid,
        rawMaterialId: String(line.materialId), qtyReceived: r.qty, unitCost: lotCost,
        qc: { result: 'hold' }, poId: String(po._id), lineIndex: r.index })
      lotIds.push(inw._id)
      receiptLines.push({ index: r.index, materialId: lines[r.index].materialId, qty: r.qty, unitCost: r.cost })
    }
    // Persist the actual cost onto the PO line (recordInwarding advanced qty/status but not line cost).
    const fresh = await MaterialPO.findOne({ _id: po._id, orgId })
    if (fresh) {
      const fl = fresh.get('lines') as any[]
      for (const r of valid) if (r.cost != null && fl[r.index]) fl[r.index].unitCost = r.cost
      // One self-describing receipt entry per event: the first photo carries the token/lines/lotIds,
      // extra photos are attached to the same event as additional photo rows.
      const entries = receiptPhotoEntries(res, photos) as any[]
      entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines, lotIds }
      ;(fresh.get('receipts') as any[]).push(...entries)
      fresh.set(receiptStamp(res))
      if (fresh.get('status') === 'closed') fresh.set(autoCloseStamp(res))   // last line completed the PO
      await fresh.save()
      void notifyPoEvent(orgId, String(fresh._id), 'received')
      if (fresh.get('status') === 'closed') void markPayableDueForPo(orgId, fresh).catch(() => {})
    }
    res.json({ status: fresh ? fresh.get('status') : undefined })
  } catch (err: any) {
    if (err?.message === 'po_not_receivable') return res.status(409).json({ error: 'raw_po_not_receivable' })
    console.error('[raw po receive]', err)
    res.status(400).json({ error: 'raw_po_receive_failed' })
  }
})

// Short-close a receivable raw PO: stop expecting the balance and move it to the terminal 'closed'
// state (closeReason 'short_closed'). Payable finalises at what was received. Stock managers only.
router.post('/po/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await closePoShort(res, 'raw', req.params.id)
    if ('error' in r) return res.status(409).json({ error: 'raw_po_not_closable' })
    res.json(r)
  } catch (err) {
    console.error('[raw po close]', err)
    res.status(400).json({ error: 'raw_po_close_failed' })
  }
})

const REVERSE_CODE: Record<string, number> = {
  receipt_not_found: 404, po_not_found: 404, receipt_already_reversed: 409, receipt_not_reversible: 409,
}

router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const out = await reverseReceipt({ orgId: res.locals.orgId, poId: String(req.params.id),
      receiptId: String(req.params.receiptId), by: res.locals.uid })
    res.json(out)
  } catch (err: any) {
    const code = REVERSE_CODE[err?.message]
    if (code) return res.status(code).json({ error: err.message })
    console.error('[raw receipt reverse]', err)
    res.status(400).json({ error: 'raw_receipt_reverse_failed' })
  }
})

// Reject = hard delete a draft/pending PO. Approver deletes any; creator deletes own un-submitted draft.
router.delete('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await rejectPoByKind(res, 'raw', req.params.id)
    if ('error' in r) {
      const code = r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 409
      return res.status(code).json({ error: r.error })
    }
    res.json(r)
  } catch (err) {
    console.error('[raw po reject]', err)
    res.status(400).json({ error: 'raw_po_reject_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'raw' }).populate('vendorId').lean()
    if (!po || po.status === 'draft' || po.status === 'pending_approval') return res.status(409).json({ error: 'raw_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    // org-scoped lookup (defense-in-depth): even a poisoned PO line cannot resolve to another
    // tenant's catalogue, so the PDF can never disclose foreign material names/pricing.
    const mats = await RawMaterial.find({ _id: { $in: po.lines.map((l: any) => l.materialId) }, orgId })
      .select('name hsn unitCost gstRate countryOfOrigin').lean()
    const byId = new Map(mats.map(m => [String(m._id), m]))
    await MaterialPO.updateOne({ _id: po._id },
      { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    const company = (org as any)?.company ?? {}
    const vendor = po.vendorId as any
    const totals = computePoTotals(
      po.lines.map((l: any) => {
        const m = byId.get(String(l.materialId)) as any
        // Use the price + GST entered on the PO (fall back to the material master).
        return { name: m?.name ?? 'Item', hsn: m?.hsn, qty: l.qtyOrdered,
          unitCost: l.unitCost ?? l.estUnitCost ?? m?.unitCost, gstRate: l.gstRate ?? m?.gstRate }
      }),
      company.gstin, vendor?.gstin,
    )
    streamPoPdf(res, {
      company: {
        legalName: company.legalName ?? (org as any)?.name, gstin: company.gstin, pan: company.pan,
        billingAddress: company.billingAddress, shippingAddress: company.shippingAddress,
        contactPhone: company.contactPhone, contactEmail: company.contactEmail, logo: company.logo,
      },
      vendor: { name: vendor?.name ?? 'Vendor', address: vendor?.address, gstin: vendor?.gstin },
      meta: { poNumber: po.poNumber, poDate: new Date(po.createdAt).toISOString().slice(0, 10), status: po.status },
      lines: totals.lines.map(l => ({ name: l.name, hsn: l.hsn, qty: l.qty,
        unitCost: l.unitCost, taxable: l.taxable, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.total })),
      totals: { grandTotal: totals.grandTotal, amountWords: totals.amountWords },
    })
  } catch (err) {
    console.error('[raw po pdf]', err)
    res.status(400).json({ error: 'raw_po_pdf_failed' })
  }
})

// List lots with derived remaining + material name. Optional ?status= filter.
router.get('/lots', requireAuth, async (req, res) => {
  if (!FLOOR_READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const canSeeCost = READ_ROLES.some(r => hasRole(res, r))
  try {
    const orgId = res.locals.orgId
    const q: Record<string, unknown> = { orgId }
    // status accepts a single value or a comma list (e.g. "open,exhausted" — the adjustable set).
    const statuses = String(req.query.status || '').split(',').map(s => s.trim())
      .filter(s => ['open', 'exhausted', 'closed', 'quarantined'].includes(s))
    if (statuses.length === 1) q.status = statuses[0]
    else if (statuses.length > 1) q.status = { $in: statuses }
    const onlyCat = String(req.query.category || '')
    const exclude = String(req.query.exclude || '')
    const [lots, remaining, materials, org] = await Promise.all([
      GrainLot.find(q).sort({ createdAt: -1 }).populate('vendorId', 'name').lean(),
      onHandByRawLot(orgId),
      RawMaterial.find({ orgId }).select('name varietyKey category').lean(),
      Organization.findOne({ slug: orgId }).select('settings.expiryWarnDays').lean(),
    ])
    const expiryWarnDays = (org as any)?.settings?.expiryWarnDays ?? 14
    const nameById = new Map(materials.map(m => [String(m._id), m.name as string]))
    const varietyById = new Map(materials.map(m => [String(m._id), (m as any).varietyKey as string]))
    const catById = new Map(materials.map(m => [String(m._id), (m as any).category as string]))
    let items = lots.map((l: any) => {
      const item = {
        ...l,
        materialName: nameById.get(String(l.rawMaterialId)) ?? '—',
        varietyKey: varietyById.get(String(l.rawMaterialId)) ?? null,
        category: catById.get(String(l.rawMaterialId)) ?? null,
        vendorName: (l.vendorId as any)?.name ?? null,
        remaining: remaining[l.lotId] ?? 0,
      }
      if (!canSeeCost) delete item.unitCost   // money stays manager-only; floor forms only need remaining/status
      return item
    })
    // Same raw/intermediate split as the material list: additive lots belong to Intermediate Goods.
    if (onlyCat) items = items.filter(l => catById.get(String(l.rawMaterialId)) === onlyCat)
    else if (exclude) items = items.filter(l => catById.get(String(l.rawMaterialId)) !== exclude)
    res.json({ items, expiryWarnDays })
  } catch (err) {
    console.error('[raw lots list]', err)
    res.status(400).json({ error: 'raw_lots_failed' })
  }
})

// Signed-delta manual adjustment of a specific lot's remaining (WS-4 #12). Append-only ledger row,
// reason ∈ the 5 shared adjustment reasons (stored in note for reporting).
router.post('/lots/:lotId/adjust', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const delta = Number(req.body?.delta)
  const reason = String(req.body?.reason ?? '').trim()
  if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!ADJUST_REASON_SET.has(reason)) return res.status(400).json({ error: 'invalid_reason' })
  try {
    const lot = await GrainLot.findOne({ orgId: res.locals.orgId, lotId: req.params.lotId })
    if (!lot) return res.status(404).json({ error: 'not_found' })
    await RawMaterialLedger.create({
      orgId: res.locals.orgId, rawMaterialId: lot.get('rawMaterialId'), lotId: lot.get('lotId'),
      delta, reason: 'adjustment', note: `${reason}: ${ADJUST_REASON_LABELS[reason as AdjustReason]}`,
      createdBy: res.locals.uid,
    })
    // A top-up that lifts an over-drawn (exhausted) lot back above zero reopens it, so the re-added
    // stock is drawable (FEFO only draws 'open' lots) and the lot is no longer mislabelled as empty.
    if (lot.get('status') === 'exhausted' && delta > 0) {
      const rows = await RawMaterialLedger.find({ orgId: res.locals.orgId, lotId: lot.get('lotId') }).select('delta').lean()
      const remaining = rows.reduce((s, r) => s + (Number(r.delta) || 0), 0)
      if (remaining > 0) await GrainLot.updateOne({ orgId: res.locals.orgId, lotId: lot.get('lotId') }, { $set: { status: 'open' } })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw lot adjust]', err)
    res.status(400).json({ error: 'raw_adjust_failed' })
  }
})

// Record a delivery (standalone or PO-linked). Creates a lot (+ receipt row when open).
// Material-level stock adjustment — works even when the material has no lot yet. Writes the adjustment
// against a stable per-material "adjustment lot" (created on first use), so on-hand can be seeded or
// corrected for ANY defined material (raw / repack / additive), not only ones with a receipt lot. This
// relaxes the old "can only adjust items that already have stock" rule to match the variety-level flow.
router.post('/:id/adjust', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const delta = Number(req.body?.delta)
  const reason = String(req.body?.reason ?? '').trim()
  if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!ADJUST_REASON_SET.has(reason)) return res.status(400).json({ error: 'invalid_reason' })
  try {
    const orgId = res.locals.orgId
    const mat = await RawMaterial.findOne({ _id: req.params.id, orgId })
    if (!mat) return res.status(404).json({ error: 'not_found' })
    // The material's manual/seed lot: qtyReceived 0 is what distinguishes it from a real receipt, so we
    // find it by (material, qtyReceived 0) regardless of its id. When minting one, give it a readable
    // Optional cost for seeded opening stock. Left blank, the lot carries no cost and valuation falls
    // back to the material's master price; entered, it pins what this stock was actually worth.
    const seedCost = req.body?.unitCost != null && Number(req.body.unitCost) > 0 ? Number(req.body.unitCost) : undefined
    // "lot 0" — GRN-<code>-000 — not the old ADJ-<objectId>. Grain codes are shared per code (BA covers
    // barley/baking-soda/…), so if a same-code sibling already took -000, fall back to the next number
    // from the shared lot counter — still human-readable, and guaranteed unique.
    let lot = await GrainLot.findOne({ orgId, rawMaterialId: mat._id, qtyReceived: 0 })
    if (!lot) {
      const seedId = `GRN-${varietyCode((mat as any).varietyKey)}-000`
      const clash = await GrainLot.findOne({ orgId, lotId: seedId }).lean()
      const newLotId = clash ? await assignLotId(orgId, (mat as any).varietyKey) : seedId
      lot = await GrainLot.create({
        orgId, rawMaterialId: mat._id, lotId: newLotId, qtyReceived: 0, status: 'open',
        receivedBy: res.locals.uid, receivedAt: new Date(), unitCost: seedCost,
      })
    } else if (seedCost != null) {
      // Re-seeding with a price corrects the existing seed lot rather than minting a second one.
      await GrainLot.updateOne({ _id: lot._id }, { $set: { unitCost: seedCost } })
    }
    const lotId = lot.get('lotId') as string
    await RawMaterialLedger.create({
      orgId, rawMaterialId: mat._id, lotId, delta, reason: 'adjustment',
      note: `${reason}: ${ADJUST_REASON_LABELS[reason as AdjustReason]}`, createdBy: res.locals.uid,
    })
    // A top-up that lifts the adjustment lot back above zero reopens it so the stock stays drawable.
    if (lot.get('status') === 'exhausted' && delta > 0) {
      const rows = await RawMaterialLedger.find({ orgId, lotId }).select('delta').lean()
      if (rows.reduce((s, r) => s + (Number(r.delta) || 0), 0) > 0) await GrainLot.updateOne({ orgId, lotId }, { $set: { status: 'open' } })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw material adjust]', err)
    res.status(400).json({ error: 'raw_adjust_failed' })
  }
})

router.post('/inwarding', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    const result = await recordInwarding({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      rawMaterialId: String(b.rawMaterialId || ''), qtyReceived: Number(b.qtyReceived),
      vendorId: b.vendorId || undefined, supplierBatchRef: b.supplierBatchRef || undefined,
      unitCost: b.unitCost != null && Number(b.unitCost) > 0 ? Number(b.unitCost) : undefined,
      // Optional printed best-before date (yyyy-mm-dd or ISO); anchored at UTC noon to avoid tz drift.
      // Invalid/blank ⇒ undefined → service falls back to the material's shelf life.
      expiresAt: parseExpiry(b.expiresAt),
      qc: b.qc ? { moisture: b.qc.moisture != null ? Number(b.qc.moisture) : undefined,
        foreignMatter: b.qc.foreignMatter != null ? Number(b.qc.foreignMatter) : undefined,
        result: b.qc.result === 'hold' ? 'hold' : 'pass' } : undefined,
      poId: b.poId || undefined, lineIndex: b.lineIndex != null ? Number(b.lineIndex) : undefined,
    })
    res.json(result)
  } catch (err: any) {
    const code = err?.message
    if (['invalid_value', 'raw_material_not_found', 'po_not_receivable'].includes(code))
      return res.status(code === 'invalid_value' ? 400 : 409).json({ error: code })
    console.error('[raw inwarding]', err)
    res.status(400).json({ error: 'raw_inwarding_failed' })
  }
})

router.post('/lots/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    await closeLot({ orgId: res.locals.orgId, lotDocId: String(req.params.id),
      closedReason: req.body?.closedReason || undefined, closedBy: res.locals.uid })
    res.json({ ok: true })
  } catch (err: any) {
    const code = err?.message
    if (code === 'lot_not_found') return res.status(404).json({ error: code })
    if (code === 'lot_not_open') return res.status(409).json({ error: code })
    console.error('[raw lot close]', err)
    res.status(400).json({ error: 'raw_lot_close_failed' })
  }
})

// HACCP incoming-goods inspection: release (pass) or reject (fail) a quarantined lot, recording the
// moisture/foreign-matter reading + inspector. Open to inventory managers and the quality manager.
router.post('/lots/:id/quarantine', requireAuth, async (req, res) => {
  if (![...INV_ROLES, 'quality_manager'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const decision = req.body?.decision
  if (decision !== 'release' && decision !== 'reject') return res.status(400).json({ error: 'invalid_value' })
  const qcBody = req.body?.qc ?? {}
  // Photo evidence is mandatory on every disposition, release AND reject — a rejected lot is the one
  // most likely to be argued about later (vendor claim, insurance), so it needs a picture too.
  const photos = parseInspectionPhotos(qcBody.photos)
  if (!photos.length) return res.status(400).json({ error: 'inspection_photo_required' })
  // Numeric reading bag: keep only known grain-inspection parameters with a finite value.
  const readings: Record<string, number> = {}
  const rawReadings = (qcBody.readings ?? {}) as Record<string, unknown>
  for (const k of Object.keys(rawReadings)) {
    if (!GRAIN_READING_KEYS.has(k)) continue
    const n = Number(rawReadings[k])
    if (rawReadings[k] !== null && rawReadings[k] !== '' && Number.isFinite(n)) readings[k] = n
  }
  // Qualitative visual checks: only the known keys, coerced to booleans.
  const visual: Record<string, boolean> = {}
  const rawVisual = (qcBody.visual ?? {}) as Record<string, unknown>
  for (const k of Object.keys(rawVisual)) if (GRAIN_VISUAL_KEYS.has(k)) visual[k] = !!rawVisual[k]
  // CO₂ fumigation treatment date — its own field, independent of any COA.
  const fd = qcBody.fumigationDate ? new Date(String(qcBody.fumigationDate)) : undefined
  const fumigationDate = fd && !isNaN(fd.getTime()) ? fd : undefined
  // Supplier COA attachment (optional): validate the URL through the same storage-only guard as lab
  // reports, so the client can't stash an arbitrary link on the lot.
  const coaEntry = parseLabReports(qcBody.coa ? [qcBody.coa] : [])[0]
  const coa = coaEntry ? { url: coaEntry.url, name: coaEntry.name } : undefined
  const qc = {
    moisture: qcBody.moisture != null && Number.isFinite(Number(qcBody.moisture)) ? Number(qcBody.moisture) : readings.moisture,
    foreignMatter: qcBody.foreignMatter != null && Number.isFinite(Number(qcBody.foreignMatter)) ? Number(qcBody.foreignMatter) : readings.foreignMatter,
    readings,
    visual,
    odour: qcBody.odour === 'musty' ? 'musty' as const : qcBody.odour === 'normal' ? 'normal' as const : undefined,
    fumigationDate,
    coa,
    outOfSpec: Array.isArray(qcBody.outOfSpec) ? qcBody.outOfSpec.filter((s: unknown) => typeof s === 'string').slice(0, 40) : undefined,
    overrideNote: typeof qcBody.overrideNote === 'string' ? qcBody.overrideNote : undefined,
    notes: typeof qcBody.notes === 'string' ? qcBody.notes : undefined,
    photos,
  }
  const labReports = parseLabReports(req.body?.labReports)
  try {
    await disposeQuarantine({ orgId: res.locals.orgId, lotDocId: String(req.params.id), decision,
      by: res.locals.uid, byName: res.locals.displayName || undefined, qc, labReports })
    res.json({ ok: true })
  } catch (err: any) {
    const code = err?.message
    if (code === 'lot_not_found') return res.status(404).json({ error: code })
    if (code === 'lot_not_quarantined') return res.status(409).json({ error: code })
    // Releasing a lot with a reading outside the reviewed limits needs a written justification.
    if (code === 'override_note_required') return res.status(400).json({ error: code, outOfSpec: err.outOfSpec ?? [] })
    console.error('[raw lot quarantine]', err)
    res.status(400).json({ error: 'raw_lot_quarantine_failed' })
  }
})

// Incoming-goods inspection escalation sweep. Same two-caller shape as the compliance / QC sweeps:
//   1. Cron: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` → sweep every org (run hourly).
//   2. Manager: a valid Firebase token + plant/ops manager → sweep this org on demand.
router.post('/grain-inspection/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await grainInspectionSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!['plant_manager', 'ops_manager'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
    res.json(await grainInspectionSweep(res.locals.orgId))
  })
})

export default router
