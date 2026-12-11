import { Router } from 'express'
import RawMaterial from '../models/RawMaterial'
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
import { recordInwarding } from '../services/rawInwarding'
import { listPosByKind, submitPoByKind, approvePoByKind, rejectPoByKind, isApprover, parsePoLines, receiptStamp, parseReceiptPhotos, receiptPhotoEntries, lastLinePrices, restCreatedPo, autoCloseStamp, closePoShort, correctPoPrices, PRICE_CORRECT_CODE } from '../services/materialPoLifecycle'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'
import { notifyPoEvent } from '../services/email'
import { markPayableDueForPo } from '../services/accountEntries'

// Purchase-order flow for INTERMEDIATE goods — the non-grain bulk materials we buy in and pack
// in-house (e.g. haldi). These live in the same RawMaterial collection as raw materials, so PO
// lines resolve against RawMaterial; the 'intermediate' kind keeps this history separate from the
// raw-material PO list. Receiving reuses the existing intermediate-goods intake (inwarding).
const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor', 'quality_manager']

// Only non-grain materials qualify as intermediate goods (grain is milled, not packed as-is).
async function findNonGrain(orgId: string, ids: string[]) {
  return RawMaterial.find({ _id: { $in: ids }, orgId, category: { $ne: 'grain' } }).select('_id').lean()
}

// Raise a draft intermediate PO for explicitly chosen lines. One vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const lines = parsePoLines(req.body?.lines)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const found = await findNonGrain(orgId, lines.map(l => l.materialId))
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'intermediate', createdBy: res.locals.uid,
      createdByName: res.locals.displayName || '', status: 'draft', poNumber: `IM-${Date.now()}`, lines })
    const status = await restCreatedPo(res, po)
    res.json({ id: po._id, status })
  } catch (err) {
    console.error('[intermediate po adhoc]', err)
    res.status(400).json({ error: 'intermediate_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const [pos, lastPrices] = await Promise.all([
      listPosByKind(res, 'intermediate', req.query.from as string, req.query.to as string),
      lastLinePrices(res.locals.orgId, 'intermediate'),
    ])
    res.json({ pos, lastPrices })
  } catch (err) {
    console.error('[intermediate po list]', err)
    res.status(400).json({ error: 'intermediate_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'intermediate' })
    const status = po?.get('status')
    if (!po || (status !== 'draft' && status !== 'pending_approval')) return res.status(409).json({ error: 'intermediate_po_locked' })
    if (status === 'pending_approval' && !isApprover(res)) return res.status(403).json({ error: 'forbidden' })
    if (Array.isArray(req.body.lines)) {
      const lines = parsePoLines(req.body.lines)
      // IDOR guard: every line must reference a non-grain RawMaterial in the caller's org.
      const found = await findNonGrain(res.locals.orgId, lines.map(l => l.materialId))
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[intermediate po patch]', err)
    res.status(400).json({ error: 'intermediate_po_update_failed' })
  }
})

router.post('/po/:id/submit', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await submitPoByKind(res, 'intermediate', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'intermediate_po_not_submittable' })
    res.json(r)
  } catch (err) {
    console.error('[intermediate po submit]', err)
    res.status(400).json({ error: 'intermediate_po_submit_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await approvePoByKind(res, 'intermediate', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'intermediate_po_not_approvable' })
    res.json(r)
  } catch (err) {
    console.error('[intermediate po approve]', err)
    res.status(400).json({ error: 'intermediate_po_approve_failed' })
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
    const r = await correctPoPrices(res, 'intermediate', req.params.id, req.body?.prices)
    if ('error' in r) return res.status(PRICE_CORRECT_CODE[r.error]).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[intermediate po prices]', err)
    res.status(400).json({ error: 'intermediate_po_price_correct_failed' })
  }
})

// Receive goods against an approved intermediate PO — inwards each line (lot + ledger) and advances
// the PO. Intermediate goods share the RawMaterial inwarding path. Managers only.
router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'intermediate' })
    if (!po) return res.status(409).json({ error: 'intermediate_po_not_receivable' })

    // (a) Idempotency: a repeat receive with a token we've already applied is a no-op. Must run BEFORE
    // the status gate — a fully-received PO flips to status 'received', which would otherwise 409 a
    // legitimate retry (double-click / network retry) before we ever inspect the token.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    if (!['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'intermediate_po_not_receivable' })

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
      // Land intermediate goods quarantined (HACCP incoming-goods hold), mirroring raw-grain and
      // vendor-invoice intake: no ledger row until the QM inspects and releases it via /quality/inspection.
      // Bought-in food ingredients (flour, additives) must clear an incoming inspection before use.
      const inw = await recordInwarding({ orgId, createdBy: res.locals.uid,
        rawMaterialId: String(lines[r.index].materialId), qtyReceived: r.qty, unitCost: r.cost,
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
    if (err?.message === 'po_not_receivable') return res.status(409).json({ error: 'intermediate_po_not_receivable' })
    console.error('[intermediate po receive]', err)
    res.status(400).json({ error: 'intermediate_po_receive_failed' })
  }
})

// Short-close a receivable intermediate PO → terminal 'closed' (closeReason 'short_closed').
router.post('/po/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await closePoShort(res, 'intermediate', req.params.id)
    if ('error' in r) return res.status(409).json({ error: 'intermediate_po_not_closable' })
    res.json(r)
  } catch (err) {
    console.error('[intermediate po close]', err)
    res.status(400).json({ error: 'intermediate_po_close_failed' })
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
    console.error('[intermediate receipt reverse]', err)
    res.status(400).json({ error: 'intermediate_receipt_reverse_failed' })
  }
})

router.delete('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await rejectPoByKind(res, 'intermediate', req.params.id)
    if ('error' in r) {
      const code = r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 409
      return res.status(code).json({ error: r.error })
    }
    res.json(r)
  } catch (err) {
    console.error('[intermediate po reject]', err)
    res.status(400).json({ error: 'intermediate_po_reject_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'intermediate' }).populate('vendorId').lean()
    if (!po || po.status === 'draft' || po.status === 'pending_approval') return res.status(409).json({ error: 'intermediate_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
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
    console.error('[intermediate po pdf]', err)
    res.status(400).json({ error: 'intermediate_po_pdf_failed' })
  }
})

export default router
