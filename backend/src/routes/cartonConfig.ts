import { Router } from 'express'
import CartonConfig from '../models/CartonConfig'
import { requireAuth, hasRole } from '../middleware/auth'

// Packs-per-carton config, keyed by pack size (W4e). Read: any authed user. Edit: managers.
const router = Router()
const EDIT_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager', 'quality_manager']

router.get('/', requireAuth, async (_req, res) => {
  const items = await CartonConfig.find({ orgId: res.locals.orgId })
    .sort({ packSizeGrams: 1 }).select('packSizeGrams packsPerCarton').lean()
  res.json({ items })
})

router.put('/', requireAuth, async (req, res) => {
  if (!EDIT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const packSizeGrams = Number(req.body?.packSizeGrams)
  const packsPerCarton = Number(req.body?.packsPerCarton)
  if (!Number.isFinite(packSizeGrams) || packSizeGrams <= 0 || !Number.isFinite(packsPerCarton) || packsPerCarton <= 0)
    return res.status(400).json({ error: 'invalid_value' })
  await CartonConfig.findOneAndUpdate(
    { orgId: res.locals.orgId, packSizeGrams },
    { $set: { packsPerCarton, createdBy: res.locals.uid } },
    { upsert: true })
  res.json({ ok: true })
})

router.delete('/:packSizeGrams', requireAuth, async (req, res) => {
  if (!EDIT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  await CartonConfig.deleteOne({ orgId: res.locals.orgId, packSizeGrams: Number(req.params.packSizeGrams) })
  res.json({ ok: true })
})

export default router
