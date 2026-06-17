import { Router } from 'express'
import Organization from '../models/Organization'
import StockAdjustment from '../models/StockAdjustment'
import { requireAuth } from '../middleware/auth'
import { computeStock, projectShortfall } from '../services/stock'

const router = Router()
const STOCK_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const REASONS = new Set(['found_stock', 'spillage', 'write_off', 'correction'])

// Per-variety on-hand + shortfall projection.
router.get('/', requireAuth, async (_req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const stock = await computeStock(res.locals.orgId)
    const projection = await projectShortfall(res.locals.orgId, stock, horizonDays)
    res.json({ horizonDays, stock, projection })
  } catch (err) {
    console.error('[stock get]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

router.get('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (req.query.variety) filter.grainVariety = String(req.query.variety)
  const items = await StockAdjustment.find(filter).sort({ createdAt: -1 }).limit(100)
  res.json(items)
})

router.post('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const grainVariety = String(req.body?.grainVariety ?? '').trim()
  const deltaKg = Number(req.body?.deltaKg)
  const reason = String(req.body?.reason ?? '').trim()
  if (!grainVariety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(deltaKg) || deltaKg === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  try {
    const adj = await StockAdjustment.create({
      orgId: res.locals.orgId, grainVariety, deltaKg,
      reason: REASONS.has(reason) ? reason : reason.slice(0, 120),
      createdBy: res.locals.uid,
    })
    res.json(adj)
  } catch (err) {
    console.error('[stock adjust]', err)
    res.status(400).json({ error: 'stock_adjust_failed' })
  }
})

export default router
