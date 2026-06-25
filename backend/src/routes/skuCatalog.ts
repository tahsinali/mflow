import { Router } from 'express'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import MaterialBom from '../models/MaterialBom'
import { ensureProductConfig } from '../services/skuDetermination'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const MODES = ['in_house', 'outsourced', 'repack']
const FORMS = ['pouch', 'jar', 'carton']

// List mappings (optionally filter by status / client). Pending ones surface first.
// Excludes active:false by default; pass ?includeInactive=1 to return all.
router.get('/', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (!req.query.includeInactive) filter.active = { $ne: false }
  if (req.query.status) filter.status = String(req.query.status)
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const items = await ClientSkuMapping.find(filter).sort({ status: 1, updatedAt: -1 }).limit(500)
  res.json(items)
})

// Edit a mapping's determined fields (corrections from the catalog UI).
router.patch('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const set: Record<string, unknown> = {}
  if (typeof b.grainVariety === 'string' || b.grainVariety === null) set.grainVariety = b.grainVariety
  if (typeof b.productLabel === 'string' && b.productLabel.trim()) set.productLabel = b.productLabel.trim()
  if (typeof b.shortLabel === 'string') set.shortLabel = b.shortLabel.trim()   // '' clears it
  if (b.packSizeGrams !== undefined) { const n = Number(b.packSizeGrams); if (Number.isFinite(n) && n > 0) set.packSizeGrams = n }
  if (FORMS.includes(b.packForm)) set.packForm = b.packForm
  if (MODES.includes(b.productionMode)) set.productionMode = b.productionMode
  // Price master (₹/unit). Empty string / null clears a price; non-negative numbers set it.
  for (const k of ['nlc', 'mrp', 'sellingPrice'] as const) {
    if (b[k] === '' || b[k] === null) set[k] = null
    else if (b[k] !== undefined) { const n = Number(b[k]); if (Number.isFinite(n) && n >= 0) set[k] = n }
  }
  if (b.gstRate !== undefined) { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0 && n <= 100) set.gstRate = n }
  if (Object.keys(set).length === 0) return res.status(400).json({ error: 'nothing_to_update' })
  try {
    const m = await ClientSkuMapping.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true })
    if (!m) return res.status(404).json({ error: 'not_found' })
    res.json(m)
  } catch (err) {
    console.error('[sku patch]', err)
    res.status(400).json({ error: 'sku_update_failed' })
  }
})

// Confirm a mapping (pending → confirmed); from then on it's a fast lookup.
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const m = await ClientSkuMapping.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId },
    { $set: { status: 'confirmed', confirmedBy: res.locals.uid, confirmedAt: new Date() } },
    { new: true },
  )
  if (!m) return res.status(404).json({ error: 'not_found' })
  await ensureProductConfig(res.locals.orgId, m.get('grainVariety') ?? null, m.get('productionMode'), res.locals.uid)
  res.json(m)
})

// Reactivate a previously deactivated SKU mapping (sets active:true).
router.post('/:id/reactivate', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const m = await ClientSkuMapping.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!m) return res.status(404).json({ error: 'not_found' })
    m.set('active', true)
    await m.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[sku-catalog reactivate]', err)
    res.status(400).json({ error: 'sku_reactivate_failed' })
  }
})

// Guarded delete for a SKU mapping. Hard-deletes only when fully unreferenced (no production jobs,
// no finished-goods lots, and not used as a BOM productSku). Otherwise soft-deactivates (active:false)
// so it is hidden from active lists while preserving history.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const id = req.params.id
    const orgId = res.locals.orgId as string
    const m = await ClientSkuMapping.findOne({ _id: id, orgId })
    if (!m) return res.status(404).json({ error: 'not_found' })
    const clientSku = m.get('clientSku') as string

    const [jobs, fgLots, boms] = await Promise.all([
      ProductionJob.countDocuments({ orgId, clientSku }),
      FinishedGoodsLot.countDocuments({ orgId, clientSku }),
      MaterialBom.countDocuments({ orgId, productSku: clientSku }),
    ])

    if (jobs + fgLots + boms === 0) {
      await ClientSkuMapping.deleteOne({ _id: id, orgId })
      return res.json({ ok: true, deleted: true })
    }

    m.set('active', false)
    await m.save()
    res.json({ ok: true, deleted: false, deactivated: true, refs: { jobs, fgLots, boms } })
  } catch (err) {
    console.error('[sku-catalog delete]', err)
    res.status(400).json({ error: 'sku_delete_failed' })
  }
})

export default router
