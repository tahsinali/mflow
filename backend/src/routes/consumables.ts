import { Router } from 'express'
import mongoose from 'mongoose'
import Consumable from '../models/Consumable'
import ConsumableLedger from '../models/ConsumableLedger'
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
import { evaluateStatus, suggestOrderQty, applyReceipt } from '../services/materials'
import { onHandByConsumable } from '../services/ledgerOnHand'
import { listPosByKind, submitPoByKind, approvePoByKind, rejectPoByKind, isApprover, parsePoLines, receiptStamp, parseReceiptPhotos, receiptPhotoEntries, lastLinePrices, restCreatedPo, autoCloseStamp, closePoShort, correctPoPrices, PRICE_CORRECT_CODE } from '../services/materialPoLifecycle'
import { notifyPoEvent } from '../services/email'
import { markPayableDueForPo } from '../services/accountEntries'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'

// STANDALONE consumables inventory (face masks, hairnets, gloves…): define items, order them through
// the same PO approval flow as every other inventory kind (MaterialPO kind='consumable'), and track
// on-hand from ConsumableLedger. NOT drawn down by production jobs — stock only moves on a receipt or
// a manual adjustment.
const router = Router()

// "Supervisor and managers": who can view, define items, adjust stock, and raise POs.
const ACCESS_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor', 'quality_manager']
// Approvers / receivers — same as every other inventory kind.
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const access = (res: any) => ACCESS_ROLES.some(r => hasRole(res, r))
const inv = (res: any) => INV_ROLES.some(r => hasRole(res, r))

// on-hand per consumable = Σ ledger delta
const onHandMap = onHandByConsumable

// Allowlisted config fields for create/edit — never spread req.body.
function pickConfig(b: any) {
  const out: Record<string, unknown> = {}
  if (typeof b.name === 'string' && b.name.trim()) out.name = b.name.trim()
  if (typeof b.unit === 'string' && b.unit.trim()) out.unit = b.unit.trim()
  if (typeof b.hsn === 'string') out.hsn = b.hsn.trim()
  for (const k of ['unitCost', 'gstRate', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays']) {
    const n = Number(b[k])
    if (b[k] != null && Number.isFinite(n) && n >= 0) out[k] = n
  }
  if (b.preferredVendorId === null || b.preferredVendorId === '') out.preferredVendorId = undefined
  else if (typeof b.preferredVendorId === 'string' && mongoose.isValidObjectId(b.preferredVendorId)) out.preferredVendorId = b.preferredVendorId
  return out
}

// ── items ─────────────────────────────────────────────────────────────────────

// List active consumables with derived on-hand + stock status.
router.get('/', requireAuth, async (_req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [items, onHand] = await Promise.all([
      Consumable.find({ orgId, active: true }).sort({ name: 1 }).lean(),
      onHandMap(orgId),
    ])
    res.json({
      items: items.map((m: any) => {
        const oh = onHand[String(m._id)] ?? 0
        return { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold ?? 0, m.redThreshold ?? 0) }
      }),
    })
  } catch (err) {
    console.error('[consumables list]', err)
    res.status(400).json({ error: 'consumables_list_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const cfg = pickConfig(req.body)
    if (!cfg.name) return res.status(400).json({ error: 'invalid_value' })
    if (cfg.preferredVendorId) {
      const v = await Vendor.findOne({ _id: cfg.preferredVendorId, orgId: res.locals.orgId }).select('_id').lean()
      if (!v) return res.status(400).json({ error: 'invalid_value' })
    }
    const doc = await Consumable.create({ orgId: res.locals.orgId, createdBy: res.locals.uid, ...cfg })
    res.json({ id: doc._id })
  } catch (err) {
    console.error('[consumable create]', err)
    res.status(400).json({ error: 'consumable_create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const cfg = pickConfig(req.body)
    if (cfg.preferredVendorId) {
      const v = await Vendor.findOne({ _id: cfg.preferredVendorId, orgId: res.locals.orgId }).select('_id').lean()
      if (!v) return res.status(400).json({ error: 'invalid_value' })
    }
    const r = await Consumable.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, cfg)
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[consumable patch]', err)
    res.status(400).json({ error: 'consumable_update_failed' })
  }
})

// Soft-delete (deactivate) — keeps ledger history intact.
router.post('/:id/deactivate', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await Consumable.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { active: false })
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[consumable deactivate]', err)
    res.status(400).json({ error: 'consumable_deactivate_failed' })
  }
})

// Manual stock movement: log usage (negative) or correct a count (±). This is the ONLY way stock
// leaves — there is no job auto-deduction.
router.post('/:id/adjust', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const delta = Number(req.body?.delta)
    if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'invalid_value' })
    const item = await Consumable.findOne({ _id: req.params.id, orgId }).select('_id').lean()
    if (!item) return res.status(404).json({ error: 'not_found' })
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : undefined
    await ConsumableLedger.create({
      orgId, consumableId: item._id, delta, reason: 'adjustment', note, createdBy: res.locals.uid,
    })
    const onHand = (await onHandMap(orgId))[String(item._id)] ?? 0
    res.json({ ok: true, onHand })
  } catch (err) {
    console.error('[consumable adjust]', err)
    res.status(400).json({ error: 'consumable_adjust_failed' })
  }
})

// ── purchase orders (kind='consumable') ─────────────────────────────────────────

async function findConsumables(orgId: string, ids: string[]) {
  return Consumable.find({ _id: { $in: ids }, orgId, active: true }).select('_id').lean()
}

// Suggest a draft from items below par (one PO per preferred vendor).
router.post('/po/draft', requireAuth, async (_req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [items, onHand] = await Promise.all([
      Consumable.find({ orgId, active: true }).lean(),
      onHandMap(orgId),
    ])
    const byVendor = new Map<string, { materialId: string; qtyOrdered: number; estUnitCost?: number; gstRate?: number }[]>()
    for (const m of items as any[]) {
      const qty = suggestOrderQty(m.parLevel ?? 0, onHand[String(m._id)] ?? 0, m.orderMultiple ?? 1)
      if (qty <= 0 || !m.preferredVendorId) continue
      const key = String(m.preferredVendorId)
      const line: { materialId: string; qtyOrdered: number; estUnitCost?: number; gstRate?: number } = { materialId: String(m._id), qtyOrdered: qty }
      if (m.unitCost != null) line.estUnitCost = Number(m.unitCost)
      line.gstRate = Number(m.gstRate) || 18
      byVendor.set(key, [...(byVendor.get(key) ?? []), line])
    }
    let created = 0
    for (const [vendorId, lines] of byVendor) {
      await MaterialPO.create({ orgId, vendorId, kind: 'consumable', createdBy: res.locals.uid,
        createdByName: res.locals.displayName || '', status: 'draft', poNumber: `CN-${Date.now()}-${created}`, lines })
      created++
    }
    res.json({ created })
  } catch (err) {
    console.error('[consumable po draft]', err)
    res.status(400).json({ error: 'consumable_po_draft_failed' })
  }
})

// Raise a draft consumable PO for explicitly chosen lines. One vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const lines = parsePoLines(req.body?.lines)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const found = await findConsumables(orgId, lines.map(l => l.materialId))
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'consumable', createdBy: res.locals.uid,
      createdByName: res.locals.displayName || '', status: 'draft', poNumber: `CN-${Date.now()}`, lines })
    const status = await restCreatedPo(res, po)
    res.json({ id: po._id, status })
  } catch (err) {
    console.error('[consumable po adhoc]', err)
    res.status(400).json({ error: 'consumable_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const [pos, lastPrices] = await Promise.all([
      listPosByKind(res, 'consumable', req.query.from as string, req.query.to as string),
      lastLinePrices(res.locals.orgId, 'consumable'),
    ])
    res.json({ pos, lastPrices })
  } catch (err) {
    console.error('[consumable po list]', err)
    res.status(400).json({ error: 'consumable_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'consumable' })
    const status = po?.get('status')
    if (!po || (status !== 'draft' && status !== 'pending_approval')) return res.status(409).json({ error: 'consumable_po_locked' })
    if (status === 'pending_approval' && !isApprover(res)) return res.status(403).json({ error: 'forbidden' })
    if (Array.isArray(req.body.lines)) {
      const lines = parsePoLines(req.body.lines)
      const found = await findConsumables(res.locals.orgId, lines.map(l => l.materialId))
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[consumable po patch]', err)
    res.status(400).json({ error: 'consumable_po_update_failed' })
  }
})

router.post('/po/:id/submit', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await submitPoByKind(res, 'consumable', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'consumable_po_not_submittable' })
    res.json(r)
  } catch (err) {
    console.error('[consumable po submit]', err)
    res.status(400).json({ error: 'consumable_po_submit_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await approvePoByKind(res, 'consumable', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'consumable_po_not_approvable' })
    res.json(r)
  } catch (err) {
    console.error('[consumable po approve]', err)
    res.status(400).json({ error: 'consumable_po_approve_failed' })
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
    const r = await correctPoPrices(res, 'consumable', req.params.id, req.body?.prices)
    if ('error' in r) return res.status(PRICE_CORRECT_CODE[r.error]).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[consumable po prices]', err)
    res.status(400).json({ error: 'consumable_po_price_correct_failed' })
  }
})

// Receive goods against an approved consumable PO — writes a ConsumableLedger receipt per line and
// advances the PO. Managers only.
router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!inv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'consumable' })
    if (!po) return res.status(409).json({ error: 'consumable_po_not_receivable' })

    // Idempotency: a repeat receive carrying a token we've already applied is a no-op. Must run
    // BEFORE the status gate below — a fully-received PO flips to status 'received', which would
    // otherwise 409 a legitimate retry (double-click / network retry) before we ever inspect the token.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    if (!['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'consumable_po_not_receivable' })
    const photos = parseReceiptPhotos(req.body)
    if (photos.length === 0) return res.status(400).json({ error: 'receipt_photo_required' })
    const received: Record<number, number> = {}
    const costByIdx: Record<number, number> = {}
    for (const r of (req.body.received ?? [])) {
      const i = Number(r.index)
      received[i] = Math.max(0, Number(r.qty) || 0)
      if (r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0) costByIdx[i] = Number(r.cost)
    }
    const poLines = po.get('lines') as any[]
    // Soft over-receipt gate: 409 unless the caller confirmed the over-ship.
    const overLines = overReceiptBlocked(
      poLines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })
    const result = applyReceipt(poLines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })), received)
    const rows = poLines.map((l, i) => ({ consumableId: l.materialId, delta: received[i] ?? 0 }))
      .filter(r => r.delta > 0)
      .map(r => ({ orgId, consumableId: r.consumableId, delta: r.delta, reason: 'receipt' as const, poId: po._id, createdBy: res.locals.uid }))
    if (rows.length === 0) return res.status(400).json({ error: 'invalid_value' })
    await ConsumableLedger.insertMany(rows)
    poLines.forEach((l, i) => { l.qtyReceived = result.lines[i].qtyReceived; if (costByIdx[i] != null) l.unitCost = costByIdx[i] })
    // One self-describing receipt entry per event: the first photo carries the token/lines (consumables
    // have no lots, so no lotIds), extra photos are attached to the same event as additional photo rows.
    const receiptLines = poLines
      .map((l, i) => ({ index: i, materialId: l.materialId, qty: received[i] ?? 0, unitCost: costByIdx[i] }))
      .filter(rl => rl.qty > 0)
    const entries = receiptPhotoEntries(res, photos) as any[]
    entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines }
    ;(po.get('receipts') as any[]).push(...entries)
    po.set(receiptStamp(res))
    po.set('status', result.status)
    if (result.status === 'closed') po.set(autoCloseStamp(res))   // every line now fully received
    await po.save()
    void notifyPoEvent(orgId, String(po._id), 'received')
    if (result.status === 'closed') void markPayableDueForPo(orgId, po).catch(() => {})
    res.json({ status: result.status })
  } catch (err) {
    console.error('[consumable po receive]', err)
    res.status(400).json({ error: 'consumable_po_receive_failed' })
  }
})

// Short-close a receivable consumable PO → terminal 'closed' (closeReason 'short_closed').
router.post('/po/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await closePoShort(res, 'consumable', req.params.id)
    if ('error' in r) return res.status(409).json({ error: 'consumable_po_not_closable' })
    res.json(r)
  } catch (err) {
    console.error('[consumable po close]', err)
    res.status(400).json({ error: 'consumable_po_close_failed' })
  }
})

const REVERSE_CODE: Record<string, number> = {
  receipt_not_found: 404, po_not_found: 404, receipt_already_reversed: 409, receipt_not_reversible: 409,
}

router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!inv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const out = await reverseReceipt({ orgId: res.locals.orgId, poId: String(req.params.id),
      receiptId: String(req.params.receiptId), by: res.locals.uid })
    res.json(out)
  } catch (err: any) {
    const code = REVERSE_CODE[err?.message]
    if (code) return res.status(code).json({ error: err.message })
    console.error('[consumable receipt reverse]', err)
    res.status(400).json({ error: 'consumable_receipt_reverse_failed' })
  }
})

router.delete('/po/:id', requireAuth, async (req, res) => {
  if (!access(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await rejectPoByKind(res, 'consumable', req.params.id)
    if ('error' in r) {
      const code = r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 409
      return res.status(code).json({ error: r.error })
    }
    res.json(r)
  } catch (err) {
    console.error('[consumable po reject]', err)
    res.status(400).json({ error: 'consumable_po_reject_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!inv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'consumable' }).populate('vendorId').lean()
    if (!po || po.status === 'draft' || po.status === 'pending_approval') return res.status(409).json({ error: 'consumable_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    const mats = await Consumable.find({ _id: { $in: po.lines.map((l: any) => l.materialId) }, orgId })
      .select('name hsn unitCost gstRate').lean()
    const byId = new Map(mats.map(m => [String(m._id), m]))
    await MaterialPO.updateOne({ _id: po._id }, { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    const company = (org as any)?.company ?? {}
    const vendor = po.vendorId as any
    const totals = computePoTotals(
      po.lines.map((l: any) => {
        const m = byId.get(String(l.materialId)) as any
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
    console.error('[consumable po pdf]', err)
    res.status(400).json({ error: 'consumable_po_pdf_failed' })
  }
})

export default router
