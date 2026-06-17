import { Router } from 'express'
import PackingMaterial from '../models/PackingMaterial'
import Vendor from '../models/Vendor'
import MaterialLedger from '../models/MaterialLedger'
import MaterialBom from '../models/MaterialBom'
import { requireAuth } from '../middleware/auth'
import { computeOnHand, evaluateStatus } from '../services/materials'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'packer']

// Catalog with live on-hand + amber/red/out status.
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, deltas] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const onHand = computeOnHand(deltas.map(d => ({ materialId: String(d.materialId), delta: d.delta })))
    const items = materials.map(m => {
      const oh = onHand[String(m._id)] ?? 0
      return { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold, m.redThreshold) }
    })
    res.json({ items })
  } catch (err) {
    console.error('[materials get]', err)
    res.status(400).json({ error: 'materials_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const m = await PackingMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      category: b.category, name: b.name, size: b.size, productSku: b.productSku,
      tracking: b.tracking, unit: b.unit, preferredVendorId: b.preferredVendorId || undefined,
      parLevel: b.parLevel, amberThreshold: b.amberThreshold, redThreshold: b.redThreshold,
      orderMultiple: b.orderMultiple ?? 1,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[materials create]', err)
    res.status(400).json({ error: 'materials_create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const allow: Record<string, unknown> = {}
    for (const k of ['name', 'preferredVendorId', 'parLevel', 'amberThreshold',
      'redThreshold', 'orderMultiple', 'active', 'unit'])
      if (k in b) allow[k] = b[k]
    const updated = await PackingMaterial.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId }, allow)
    if (updated === null) return res.status(404).json({ error: 'materials_not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials patch]', err)
    res.status(400).json({ error: 'materials_update_failed' })
  }
})

router.get('/vendors', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const vendors = await Vendor.find({ orgId: res.locals.orgId, active: true }).lean()
    res.json({ vendors })
  } catch (err) {
    console.error('[vendors list]', err)
    res.status(400).json({ error: 'vendors_list_failed' })
  }
})

router.post('/vendors', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const v = await Vendor.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: b.name, address: b.address, gstin: b.gstin, contact: b.contact,
    })
    res.json({ id: v._id })
  } catch (err) {
    console.error('[vendor create]', err)
    res.status(400).json({ error: 'vendor_create_failed' })
  }
})

router.get('/bom/:sku', requireAuth, async (req, res) => {
  if (!READ_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const bom = await MaterialBom.findOne({ orgId: res.locals.orgId, productSku: req.params.sku }).lean()
    res.json({ lines: bom?.lines ?? [] })
  } catch (err) {
    console.error('[materials bom]', err)
    res.status(400).json({ error: 'materials_bom_failed' })
  }
})

router.post('/scrap', requireAuth, async (req, res) => {
  if (!['packer', 'supervisor', 'plant_manager', 'inventory_manager'].includes(res.locals.role))
    return res.status(403).json({ error: 'forbidden' })
  try {
    const qty = Math.abs(Number(req.body.qty)) || 0
    if (!req.body.materialId || qty <= 0) return res.status(400).json({ error: 'materials_scrap_invalid' })
    await MaterialLedger.create({
      orgId: res.locals.orgId, materialId: req.body.materialId, delta: -qty,
      reason: 'misprint', jobId: req.body.jobId || undefined, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials scrap]', err)
    res.status(400).json({ error: 'materials_scrap_failed' })
  }
})

export default router
