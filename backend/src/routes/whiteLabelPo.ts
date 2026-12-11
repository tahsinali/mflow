import { Router } from 'express'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
import { applyReceipt } from '../services/materials'
import { recordWhiteLabelReceipt } from '../services/finishedGoods'
import { listPosByKind, submitPoByKind, approvePoByKind, rejectPoByKind, isApprover, parsePoLines, receiptStamp, parseReceiptPhotos, receiptPhotoEntries, lastLinePrices, restCreatedPo, autoCloseStamp, closePoShort, correctPoPrices, PRICE_CORRECT_CODE } from '../services/materialPoLifecycle'
import { notifyPoEvent } from '../services/email'
import { markPayableDueForPo } from '../services/accountEntries'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'

// Purchase-order flow for WHITE-LABEL goods — outsourced finished goods we buy in from a supplier
// and receive directly into FG stock. PO lines reference ClientSkuMapping (outsourced SKUs). The PDF
// is a plain order document (name + qty): ClientSkuMapping prices are channel/sell prices, not our
// supplier cost, so we deliberately omit pricing here. Receiving reuses the white-label intake.
const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor', 'quality_manager']

async function findOutsourced(orgId: string, ids: string[]) {
  return ClientSkuMapping.find({ _id: { $in: ids }, orgId, productionMode: 'outsourced' }).select('_id').lean()
}

router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const lines = parsePoLines(req.body?.lines)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const found = await findOutsourced(orgId, lines.map(l => l.materialId))
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'whitelabel', createdBy: res.locals.uid,
      createdByName: res.locals.displayName || '', status: 'draft', poNumber: `WL-${Date.now()}`, lines })
    const status = await restCreatedPo(res, po)
    res.json({ id: po._id, status })
  } catch (err) {
    console.error('[white-label po adhoc]', err)
    res.status(400).json({ error: 'whitelabel_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const [pos, lastPrices] = await Promise.all([
      listPosByKind(res, 'whitelabel', req.query.from as string, req.query.to as string),
      lastLinePrices(res.locals.orgId, 'whitelabel'),
    ])
    res.json({ pos, lastPrices })
  } catch (err) {
    console.error('[white-label po list]', err)
    res.status(400).json({ error: 'whitelabel_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'whitelabel' })
    const status = po?.get('status')
    if (!po || (status !== 'draft' && status !== 'pending_approval')) return res.status(409).json({ error: 'whitelabel_po_locked' })
    if (status === 'pending_approval' && !isApprover(res)) return res.status(403).json({ error: 'forbidden' })
    if (Array.isArray(req.body.lines)) {
      const lines = parsePoLines(req.body.lines)
      const found = await findOutsourced(res.locals.orgId, lines.map(l => l.materialId))
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some(l => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[white-label po patch]', err)
    res.status(400).json({ error: 'whitelabel_po_update_failed' })
  }
})

router.post('/po/:id/submit', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await submitPoByKind(res, 'whitelabel', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'whitelabel_po_not_submittable' })
    res.json(r)
  } catch (err) {
    console.error('[white-label po submit]', err)
    res.status(400).json({ error: 'whitelabel_po_submit_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!isApprover(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await approvePoByKind(res, 'whitelabel', req.params.id)
    if ('error' in r) return res.status(r.error === 'price_required' ? 400 : 409).json({ error: r.error === 'price_required' ? 'price_required' : 'whitelabel_po_not_approvable' })
    res.json(r)
  } catch (err) {
    console.error('[white-label po approve]', err)
    res.status(400).json({ error: 'whitelabel_po_approve_failed' })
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
    const r = await correctPoPrices(res, 'whitelabel', req.params.id, req.body?.prices)
    if ('error' in r) return res.status(PRICE_CORRECT_CODE[r.error]).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[whitelabel po prices]', err)
    res.status(400).json({ error: 'wl_po_price_correct_failed' })
  }
})

// Receive goods against an approved white-label PO. Each received line is booked into FG stock via
// recordWhiteLabelReceipt (needs the batch code printed on the incoming goods), then the PO line's
// qtyReceived + status advance. Managers only.
router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'whitelabel' })
    if (!po) return res.status(409).json({ error: 'whitelabel_po_not_receivable' })

    // Idempotency: a repeat receive with a token we've already applied is a no-op. Must run BEFORE
    // the status gate — see raw/intermediate receive for the same reasoning.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    if (!['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'whitelabel_po_not_receivable' })
    const photos = parseReceiptPhotos(req.body)
    if (photos.length === 0) return res.status(400).json({ error: 'receipt_photo_required' })
    const lines = po.get('lines') as any[]
    const valid = (Array.isArray(req.body?.received) ? req.body.received : [])
      .map((r: any) => ({ index: Number(r.index), qty: Math.max(0, Number(r.qty) || 0),
        batchCode: String(r.batchCode || '').trim(), supplierBatchRef: String(r.supplierBatchRef || '').trim(),
        cost: r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0 ? Number(r.cost) : undefined }))
      .filter((r: { index: number; qty: number }) => r.qty > 0 && lines[r.index])
    if (valid.length === 0) return res.status(400).json({ error: 'invalid_value' })
    if (valid.some((r: { batchCode: string }) => !r.batchCode)) return res.status(400).json({ error: 'batch_code_required' })

    // Soft over-receipt gate: 409 unless the caller confirmed the over-ship.
    const received: Record<number, number> = {}
    for (const r of valid) received[r.index] = (received[r.index] ?? 0) + r.qty
    const overLines = overReceiptBlocked(
      lines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })

    const skus = await ClientSkuMapping.find({ _id: { $in: valid.map((r: { index: number }) => lines[r.index].materialId) }, orgId }).lean()
    const byId = new Map(skus.map(s => [String(s._id), s]))
    const vendorId = po.get('vendorId') ? String(po.get('vendorId')) : undefined
    // Book each line into FG stock; collect the minted lot ids so the receipt is self-describing/reversible.
    const receiptLines: { index: number; materialId: any; qty: number; unitCost?: number }[] = []
    const lotIds: any[] = []
    for (const r of valid) {
      const sku = byId.get(String(lines[r.index].materialId)) as any
      if (!sku) return res.status(400).json({ error: 'invalid_value' })
      const lot = await recordWhiteLabelReceipt(orgId, {
        clientSku: sku.clientSku, productLabel: sku.productLabel,
        grainVariety: sku.grainVariety || undefined, packSizeGrams: sku.packSizeGrams || undefined, packForm: sku.packForm || undefined,
        qty: r.qty, batchCode: r.batchCode, vendorId, supplierBatchRef: r.supplierBatchRef || undefined, unitCost: r.cost,
      }, res.locals.uid)
      lotIds.push(lot._id)
      receiptLines.push({ index: r.index, materialId: lines[r.index].materialId, qty: r.qty, unitCost: r.cost })
    }
    const applied = applyReceipt(lines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })), received)
    lines.forEach((l, i) => {
      l.qtyReceived = applied.lines[i].qtyReceived
      const rc = valid.find((v: { index: number }) => v.index === i)
      if (rc?.cost != null) l.unitCost = rc.cost
    })
    // One self-describing receipt entry per event: the first photo carries the token/lines/lotIds,
    // extra photos are attached to the same event as additional photo rows.
    const entries = receiptPhotoEntries(res, photos) as any[]
    entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines, lotIds }
    ;(po.get('receipts') as any[]).push(...entries)
    po.set(receiptStamp(res))
    po.set('status', applied.status)
    if (applied.status === 'closed') po.set(autoCloseStamp(res))   // every line now fully received
    await po.save()
    void notifyPoEvent(orgId, String(po._id), 'received')
    if (applied.status === 'closed') void markPayableDueForPo(orgId, po).catch(() => {})
    res.json({ status: applied.status })
  } catch (err) {
    console.error('[white-label po receive]', err)
    res.status(400).json({ error: 'whitelabel_po_receive_failed' })
  }
})

// Short-close a receivable white-label PO → terminal 'closed' (closeReason 'short_closed').
router.post('/po/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await closePoShort(res, 'whitelabel', req.params.id)
    if ('error' in r) return res.status(409).json({ error: 'whitelabel_po_not_closable' })
    res.json(r)
  } catch (err) {
    console.error('[white-label po close]', err)
    res.status(400).json({ error: 'whitelabel_po_close_failed' })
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
    console.error('[white-label receipt reverse]', err)
    res.status(400).json({ error: 'whitelabel_receipt_reverse_failed' })
  }
})

router.delete('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await rejectPoByKind(res, 'whitelabel', req.params.id)
    if ('error' in r) {
      const code = r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 409
      return res.status(code).json({ error: r.error })
    }
    res.json(r)
  } catch (err) {
    console.error('[white-label po reject]', err)
    res.status(400).json({ error: 'whitelabel_po_reject_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'whitelabel' }).populate('vendorId').lean()
    if (!po || po.status === 'draft' || po.status === 'pending_approval') return res.status(409).json({ error: 'whitelabel_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    const skus = await ClientSkuMapping.find({ _id: { $in: po.lines.map((l: any) => l.materialId) }, orgId })
      .select('productLabel clientSku').lean()
    const nameOf = new Map(skus.map(s => [String(s._id), s]))
    await MaterialPO.updateOne({ _id: po._id },
      { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    const company = (org as any)?.company ?? {}
    const vendor = po.vendorId as any
    const totals = computePoTotals(
      po.lines.map((l: any) => {
        const s = nameOf.get(String(l.materialId)) as any
        return { name: s?.productLabel ?? 'Item', sku: s?.clientSku, qty: l.qtyOrdered,
          unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate }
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
      lines: totals.lines.map(l => ({ name: l.name, sku: l.sku, qty: l.qty, unitCost: l.unitCost,
        taxable: l.taxable, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.total })),
      totals: { grandTotal: totals.grandTotal, amountWords: totals.amountWords },
    })
  } catch (err) {
    console.error('[white-label po pdf]', err)
    res.status(400).json({ error: 'whitelabel_po_pdf_failed' })
  }
})

export default router
