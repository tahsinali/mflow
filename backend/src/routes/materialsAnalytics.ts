import { Router } from 'express'
import { requireAuth, hasRole, hasMoneyAccess } from '../middleware/auth'
import { computeMaterialsWaste, computeMaterialTrend } from '../services/materialsAnalytics'

const router = Router()

// Materials Waste is a management-insight surface: managers + the analyst role may open it. Every ₹
// figure here (waste value, purchase value, on-order value) is a COST — material spend, never
// revenue — so analyst's income/expense split shows it fully (2026-08-19); moneyVisible now covers
// analyst too, not just hasMoneyAccess (plant_manager/accountant).
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'analyst', 'accountant', 'quality_manager']
const moneyVisibleFor = (res: Parameters<typeof hasMoneyAccess>[0]) => hasMoneyAccess(res) || hasRole(res, 'analyst')

// GET /materials-analytics?windowDays=30&category=all
// category: grain | additive | packing | consumable | all (default all)
router.get('/', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const windowDays = req.query.windowDays != null ? Number(req.query.windowDays) : undefined
    const report = await computeMaterialsWaste(res.locals.orgId, {
      windowDays,
      category: req.query.category as string | undefined,
      moneyVisible: moneyVisibleFor(res),
    })
    res.json(report)
  } catch (err) {
    console.error('[materials-analytics report]', err)
    res.status(400).json({ error: 'materials_analytics_failed' })
  }
})

// GET /materials-analytics/trend/:materialId?weeks=12 — weekly purchase-vs-consumption for one material.
router.get('/trend/:materialId', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const weeks = req.query.weeks != null ? Number(req.query.weeks) : 12
    const trend = await computeMaterialTrend(res.locals.orgId, String(req.params.materialId), weeks)
    if (!trend) return res.status(404).json({ error: 'material_not_found' })
    res.json(trend)
  } catch (err) {
    console.error('[materials-analytics trend]', err)
    res.status(400).json({ error: 'materials_analytics_trend_failed' })
  }
})

export default router
