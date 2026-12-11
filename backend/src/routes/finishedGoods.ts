import { Router } from 'express'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import { requireAuth, hasRole } from '../middleware/auth'
import { recordWhiteLabelReceipt } from '../services/finishedGoods'
import { computeFgValueReport } from '../services/fgValueReport'
import { onHandByFgLot } from '../services/ledgerOnHand'
import { ADJUST_REASON_SET } from '../config/adjustReasons'

const router = Router()
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'quality_manager']
const VALUE_ROLES = ['plant_manager', 'ops_manager'] // price/value data — managers only
const ADJUST_ROLES = ['plant_manager', 'inventory_manager', 'quality_manager']
const RECEIPT_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'quality_manager']

// Parse a YYYY-MM-DD query param into a Date (interpreted as an IST calendar day downstream).
function parseDay(s: unknown): Date | null {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const d = new Date(`${s}T00:00:00Z`)
  return Number.isNaN(d.getTime()) ? null : d
}

// Finished-goods stock: every lot with its derived on-hand, batch/expiry/mrp, and value. Optional
// ?inStock=1 to hide fully-dispatched lots.
router.get('/', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [lots, onHand] = await Promise.all([
      FinishedGoodsLot.find({ orgId }).sort({ createdAt: -1 }).lean(),
      onHandByFgLot(orgId),
    ])
    let items = lots.map(l => {
      const oh = onHand[String(l._id)] ?? 0
      return {
        _id: String(l._id), jobId: l.jobId ? String(l.jobId) : null, batchCode: l.batchCode ?? null,
        clientSku: l.clientSku ?? null, productLabel: l.productLabel ?? null,
        grainVariety: l.grainVariety ?? null, packSizeGrams: l.packSizeGrams ?? null,
        packForm: l.packForm ?? null, producedQty: l.producedQty ?? 0, onHand: oh,
        dispatched: (l.producedQty ?? 0) - oh, expiryDate: l.expiryDate ?? null, mrp: l.mrp ?? null,
        unitSellPrice: l.unitSellPrice ?? null, unitCost: l.unitCost ?? null,
        value: oh * (l.unitSellPrice ?? 0),
        // 'white_label' = bought in finished; 'production' = made in-house (no longer minted since jobs left inventory).
        source: (l as any).source ?? 'production', receivedAt: (l as any).receivedAt ?? (l as any).createdAt ?? null,
      }
    })
    if (req.query.inStock === '1') items = items.filter(i => i.onHand > 0)
    res.json({ items })
  } catch (err) {
    console.error('[fg list]', err)
    res.status(400).json({ error: 'fg_failed' })
  }
})

// FG value report: on-hand value + per-window (today/yesterday/7/15/30/90 + optional custom)
// sealed & dispatched flows, each at NLC / MRP / Selling price. Optional ?from=&to= (YYYY-MM-DD).
router.get('/value-report', requireAuth, async (req, res) => {
  if (!VALUE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const from = parseDay(req.query.from)
    const to = parseDay(req.query.to)
    const custom = from && to && from.getTime() <= to.getTime() ? { from, to } : null
    res.json(await computeFgValueReport(res.locals.orgId, { custom }))
  } catch (err) {
    console.error('[fg value-report]', err)
    res.status(400).json({ error: 'fg_value_report_failed' })
  }
})

// Signed-delta manual adjustment of a finished-goods lot's on-hand (WS-4 #12 reasons).
router.post('/lots/:lotId/adjust', requireAuth, async (req, res) => {
  if (!ADJUST_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const delta = Number(req.body?.delta)
  const reason = String(req.body?.reason ?? '').trim()
  if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!ADJUST_REASON_SET.has(reason)) return res.status(400).json({ error: 'invalid_reason' })
  try {
    const lot = await FinishedGoodsLot.findOne({ _id: req.params.lotId, orgId: res.locals.orgId })
    if (!lot) return res.status(404).json({ error: 'not_found' })
    await FinishedGoodsLedger.create({
      orgId: res.locals.orgId, lotId: lot._id, jobId: lot.get('jobId'), delta,
      reason: 'adjustment', adjustReason: reason, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[fg adjust]', err)
    res.status(400).json({ error: 'fg_adjust_failed' })
  }
})

// Receive white-label finished goods from an external supplier directly into FG stock.
router.post('/white-label-receipt', requireAuth, async (req, res) => {
  if (!RECEIPT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  if (!String(b.clientSku || '').trim() || !(Number(b.qty) > 0) || !String(b.batchCode || '').trim())
    return res.status(400).json({ error: 'invalid_value' })
  try {
    const lot = await recordWhiteLabelReceipt(res.locals.orgId, {
      clientSku: String(b.clientSku).trim(), productLabel: String(b.productLabel || b.clientSku).trim(),
      qty: Number(b.qty), batchCode: String(b.batchCode).trim(),
      vendorId: b.vendorId || undefined, supplierBatchRef: b.supplierBatchRef || undefined,
      packSizeGrams: b.packSizeGrams != null ? Number(b.packSizeGrams) : undefined,
      unitCost: b.unitCost != null ? Number(b.unitCost) : undefined,
      mrp: b.mrp != null ? Number(b.mrp) : undefined,
      receivedAt: b.receivedAt ? new Date(b.receivedAt) : undefined,
    }, res.locals.uid)
    res.json({ ok: true, lotId: String(lot._id) })
  } catch (err) {
    console.error('[fg white-label receipt]', err)
    res.status(400).json({ error: 'wl_receipt_failed' })
  }
})

export default router
