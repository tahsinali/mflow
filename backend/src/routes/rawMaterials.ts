import { Router } from 'express'
import RawMaterial from '../models/RawMaterial'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']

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

export default router
