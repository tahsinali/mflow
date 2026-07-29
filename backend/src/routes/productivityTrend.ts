import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeRoster, computeWorkerTrend } from '../services/productivityTrend'

const router = Router()

// Oversight can see the whole team + drill into anyone. A worker sees only themselves (/me).
const ACCESS_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const isOversight = (res: any) => ACCESS_ROLES.some((r) => hasRole(res, r))

// A worker's own trend — open to any authenticated user (they only ever get their own uid).
router.get('/me', requireAuth, async (_req, res) => {
  try {
    const trend = await computeWorkerTrend(res.locals.orgId, res.locals.uid)
    res.json({ trend })
  } catch (err) {
    console.error('[productivity-trend/me]', err)
    res.status(400).json({ error: 'productivity_trend_failed' })
  }
})

// Team roster — oversight only.
router.get('/roster', requireAuth, async (_req, res) => {
  if (!isOversight(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const roster = await computeRoster(res.locals.orgId)
    res.json({ roster })
  } catch (err) {
    console.error('[productivity-trend/roster]', err)
    res.status(400).json({ error: 'productivity_trend_failed' })
  }
})

// Drill into one worker — oversight only (a worker uses /me for their own).
router.get('/worker/:uid', requireAuth, async (req, res) => {
  if (!isOversight(res)) return res.status(403).json({ error: 'forbidden' })
  const uid = String(req.params.uid ?? '').trim()
  if (!uid) return res.status(400).json({ error: 'uid_required' })
  try {
    const trend = await computeWorkerTrend(res.locals.orgId, uid)
    res.json({ trend })
  } catch (err) {
    console.error('[productivity-trend/worker]', err)
    res.status(400).json({ error: 'productivity_trend_failed' })
  }
})

export default router
