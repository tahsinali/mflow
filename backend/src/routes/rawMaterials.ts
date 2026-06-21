import { Router } from 'express'
import RawMaterial from '../models/RawMaterial'
import { requireAuth, hasRole } from '../middleware/auth'
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor']

// Catalog list (Slice 2 will attach derived on-hand + status).
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const items = await RawMaterial.find({ orgId: res.locals.orgId, active: true }).sort({ name: 1 }).lean()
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
    const m = await RawMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: String(b.name).trim(), varietyKey: String(b.varietyKey).trim(),
      category: b.category, unit: b.unit,
      unitCost: b.unitCost != null ? Number(b.unitCost) : undefined,
      hsn: b.hsn || undefined, gstRate: b.gstRate != null ? Number(b.gstRate) : undefined,
      countryOfOrigin: b.countryOfOrigin || undefined,
      preferredVendorId: b.preferredVendorId || undefined,
      parLevel: Number(b.parLevel) || 0, amberThreshold: Number(b.amberThreshold) || 0,
      redThreshold: Number(b.redThreshold) || 0, orderMultiple: Number(b.orderMultiple) || 1,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[raw-materials create]', err)
    res.status(400).json({ error: 'raw_materials_create_failed' })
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
    for (const k of ['category', 'unit', 'hsn', 'countryOfOrigin'])
      if (b[k] != null) set[k] = b[k]
    for (const k of ['unitCost', 'gstRate', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple'])
      if (b[k] != null) set[k] = Number(b[k])
    if (b.preferredVendorId !== undefined) set.preferredVendorId = b.preferredVendorId || undefined
    if (b.active !== undefined) set.active = !!b.active
    const r = await RawMaterial.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: set })
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw-materials patch]', err)
    res.status(400).json({ error: 'raw_materials_update_failed' })
  }
})

// Raise a draft raw-material PO for explicitly chosen lines. One vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : []
    const lines = rawLines
      .map((l: any) => ({ materialId: String(l.materialId), qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) }))
      .filter((l: { materialId: string; qtyOrdered: number }) => l.materialId && l.qtyOrdered > 0)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const found = await RawMaterial.find({ _id: { $in: lines.map((l: any) => l.materialId) }, orgId }).select('_id').lean()
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some((l: { materialId: string; qtyOrdered: number }) => !ok.has(l.materialId)))
      return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'raw', createdBy: res.locals.uid,
      status: 'draft', poNumber: `RM-${Date.now()}`, lines })
    res.json({ id: po._id })
  } catch (err) {
    console.error('[raw po adhoc]', err)
    res.status(400).json({ error: 'raw_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (_req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const pos = await MaterialPO.find({ orgId: res.locals.orgId, kind: 'raw' })
      .sort({ createdAt: -1 }).populate('vendorId', 'name').lean()
    res.json({ pos })
  } catch (err) {
    console.error('[raw po list]', err)
    res.status(400).json({ error: 'raw_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'raw' })
    if (!po || po.get('status') !== 'draft') return res.status(409).json({ error: 'raw_po_locked' })
    if (Array.isArray(req.body.lines)) {
      const lines = req.body.lines
        .map((l: any) => ({ materialId: String(l.materialId), qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) }))
        .filter((l: { materialId: string; qtyOrdered: number }) => l.materialId && l.qtyOrdered > 0)
      // IDOR guard: every line must reference a RawMaterial in the caller's org — a PATCH must not
      // be able to inject another tenant's materialId (which the PDF would then resolve + disclose).
      const found = await RawMaterial.find({ _id: { $in: lines.map((l: { materialId: string }) => l.materialId) }, orgId: res.locals.orgId }).select('_id').lean()
      const ok = new Set(found.map(m => String(m._id)))
      if (lines.some((l: { materialId: string }) => !ok.has(l.materialId))) return res.status(400).json({ error: 'invalid_value' })
      po.set('lines', lines)
    }
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw po patch]', err)
    res.status(400).json({ error: 'raw_po_update_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await MaterialPO.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, kind: 'raw', status: 'draft' },
      { status: 'approved', approvedBy: res.locals.uid, approvedAt: new Date() })
    if (!r) return res.status(409).json({ error: 'raw_po_not_draft' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw po approve]', err)
    res.status(400).json({ error: 'raw_po_approve_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'raw' }).populate('vendorId').lean()
    if (!po || po.status === 'draft') return res.status(409).json({ error: 'raw_po_not_approved' })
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
        return { name: m?.name ?? 'Item', hsn: m?.hsn, coo: m?.countryOfOrigin, qty: l.qtyOrdered,
          unitCost: m?.unitCost, gstRate: m?.gstRate }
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
      lines: totals.lines.map(l => ({ name: l.name, hsn: l.hsn, coo: l.coo, qty: l.qty,
        unitCost: l.unitCost, taxable: l.taxable, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.total })),
      totals: { grandTotal: totals.grandTotal, amountWords: totals.amountWords },
    })
  } catch (err) {
    console.error('[raw po pdf]', err)
    res.status(400).json({ error: 'raw_po_pdf_failed' })
  }
})

export default router
