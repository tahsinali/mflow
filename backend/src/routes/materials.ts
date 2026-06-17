import { Router } from 'express'
import PackingMaterial from '../models/PackingMaterial'
import Vendor from '../models/Vendor'
import MaterialLedger from '../models/MaterialLedger'
import MaterialBom from '../models/MaterialBom'
import SystemFlag from '../models/SystemFlag'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import { requireAuth } from '../middleware/auth'
import { computeOnHand, evaluateStatus, flagsForOnHand, expandBomDemand } from '../services/materials'
import { walkProjection } from '../services/stock'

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

// POST /materials/flag-low — body-based variant (materialId in req.body); any authenticated staff.
// Registered before /:id/flag-low so the literal path wins over the param route.
router.post('/flag-low', requireAuth, async (req, res) => {
  try {
    const m = await PackingMaterial.findOne({ _id: req.body.materialId, orgId: res.locals.orgId }).lean()
    if (!m) return res.status(404).json({ error: 'materials_not_found' })
    await SystemFlag.create({
      orgId: res.locals.orgId, type: 'low_stock', severity: 'warning',
      audience: ['inventory_manager', 'plant_manager'],
      message: `Low stock flagged: ${m.name}`, source: 'packing_materials',
      payload: { materialId: String(m._id) }, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials flag-low]', err)
    res.status(400).json({ error: 'materials_flag_failed' })
  }
})

// POST /materials/:id/flag-low — frontend sends materialId in URL; any authenticated staff.
router.post('/:id/flag-low', requireAuth, async (req, res) => {
  try {
    const materialId = req.params.id
    const m = await PackingMaterial.findOne({ _id: materialId, orgId: res.locals.orgId }).lean()
    if (!m) return res.status(404).json({ error: 'materials_not_found' })
    await SystemFlag.create({
      orgId: res.locals.orgId, type: 'low_stock', severity: 'warning',
      audience: ['inventory_manager', 'plant_manager'],
      message: `Low stock flagged: ${m.name}`, source: 'packing_materials',
      payload: { materialId: String(m._id) }, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials flag-low]', err)
    res.status(400).json({ error: 'materials_flag_failed' })
  }
})

// GET /materials/alerts — reactive threshold flags + projected shortfall; INV_ROLES only.
router.get('/alerts', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const [materials, deltas, boms] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
      MaterialBom.find({ orgId }).lean(),
    ])
    const onHand = computeOnHand(deltas.map(d => ({ materialId: String(d.materialId), delta: d.delta })))
    const reactive = flagsForOnHand(materials.map(m => ({
      id: String(m._id), onHand: onHand[String(m._id)] ?? 0,
      amber: m.amberThreshold, red: m.redThreshold,
    })))
    // Projected: jobs with a deliveryDeadline inside the horizon, grouped by SKU.
    const until = new Date(); until.setDate(until.getDate() + horizonDays)
    const jobs = await ProductionJob.find({
      orgId, clientSku: { $ne: null },
      deliveryDeadline: { $lte: until },
      status: { $nin: ['completed', 'dispatched', 'cancelled'] },
    }).select('clientSku targetUnits deliveryDeadline').lean()
    const demand = expandBomDemand(
      boms.map(b => ({
        sku: b.productSku,
        lines: (b.lines as Array<{ materialId: unknown; qty: number; isDefault: boolean }>).map(l => ({
          materialId: String(l.materialId),
          qty: l.qty,
          isDefault: l.isDefault,
        })),
      })),
      jobs
        .filter(j => j.clientSku)
        .map(j => ({ sku: String(j.clientSku), units: Number(j.targetUnits) || 0 })),
    )
    const projected = Object.entries(demand)
      .map(([materialId, d]) => {
        const p = walkProjection(onHand[materialId] ?? 0, [{ day: until.toISOString().slice(0, 10), supply: 0, demand: d }])
        return { materialId, demand: d, shortfall: p.shortfallDay !== null }
      })
      .filter(x => x.shortfall)
    res.json({ horizonDays, reactive, projected })
  } catch (err) {
    console.error('[materials alerts]', err)
    res.status(400).json({ error: 'materials_alerts_failed' })
  }
})

export default router
