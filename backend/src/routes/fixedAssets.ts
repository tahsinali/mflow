import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { istMonth } from '../services/recurringExpenses'
import FixedAsset from '../models/FixedAsset'
import { sanitizeAssetInput, assetToDepreciable } from '../services/fixedAssets'
import { depreciationFor } from '../services/depreciation'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istMonth(new Date()))

// List assets + each asset's depreciation/book value for ?month= (default current IST month).
router.get('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    const docs = await FixedAsset.find({ orgId: res.locals.orgId }).sort({ purchaseDate: -1 }).lean() as any[]
    const assets = docs.map(d => {
      const dep = depreciationFor(assetToDepreciable(d), month)
      return {
        _id: String(d._id), name: d.name, cost: d.cost, purchaseDate: d.purchaseDate,
        usefulLifeYears: d.usefulLifeYears, salvageValue: d.salvageValue ?? 0,
        disposedDate: d.disposedDate ?? null, notes: d.notes ?? '',
        monthlyDepreciation: dep.thisMonth, accumulatedDepreciation: dep.accumulated, bookValue: dep.bookValue,
      }
    })
    res.json({ month, assets })
  } catch (err) { console.error('[fixedAssets.list]', err); res.status(400).json({ error: 'fixed_assets_failed' }) }
})

router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const clean = sanitizeAssetInput(req.body)
    if (!clean) return res.status(400).json({ error: 'invalid_asset' })
    const doc = await FixedAsset.create({ ...clean, orgId: res.locals.orgId, createdBy: res.locals.uid })
    res.json({ ok: true, id: String(doc._id) })
  } catch (err) { console.error('[fixedAssets.create]', err); res.status(400).json({ error: 'fixed_asset_create_failed' }) }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    // Allowlist. Editable fields + disposal. Dates parsed defensively; disposedDate:null clears disposal.
    const b = req.body ?? {}
    const $set: any = {}
    if (typeof b.name === 'string' && b.name.trim()) $set.name = b.name.trim()
    if (b.cost != null && Number.isFinite(Number(b.cost)) && Number(b.cost) >= 0) $set.cost = Number(b.cost)
    if (b.usefulLifeYears != null && Number(b.usefulLifeYears) > 0) $set.usefulLifeYears = Number(b.usefulLifeYears)
    if (b.salvageValue != null && Number(b.salvageValue) >= 0) $set.salvageValue = Number(b.salvageValue)
    if (typeof b.notes === 'string') $set.notes = b.notes.trim()
    if ('purchaseDate' in b) { const d = new Date(b.purchaseDate); if (!isNaN(d.getTime())) $set.purchaseDate = d }
    if ('disposedDate' in b) $set.disposedDate = b.disposedDate ? new Date(b.disposedDate) : null
    if ('disposalProceeds' in b) $set.disposalProceeds = b.disposalProceeds == null ? null : Number(b.disposalProceeds)
    const doc = await FixedAsset.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set }, { new: true })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[fixedAssets.patch]', err); res.status(400).json({ error: 'fixed_asset_update_failed' }) }
})

router.delete('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const doc = await FixedAsset.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[fixedAssets.delete]', err); res.status(400).json({ error: 'fixed_asset_delete_failed' }) }
})

export default router
