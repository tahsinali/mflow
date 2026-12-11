import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeDailyReview } from '../services/dailyReview'
import { computeThroughput } from '../services/productionProgressDb'

const router = Router()
const ACCESS_ROLES = ['analyst', 'plant_manager', 'ops_manager', 'quality_manager']
const DAILY_REVIEW_VALUE_ROLES = ['plant_manager']
const MAX_SPAN_MS = 366 * 24 * 3600 * 1000 // guard against an unbounded scan

router.get('/', requireAuth, async (req, res) => {
  if (!ACCESS_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const includeValue = DAILY_REVIEW_VALUE_ROLES.some(r => hasRole(res, r))
    res.json(await computeDailyReview(res.locals.orgId, { includeValue }))
  } catch (err) {
    console.error('[daily-review]', err)
    res.status(400).json({ error: 'daily_review_failed' })
  }
})

// Throughput tiles for an arbitrary [from, to) window — powers the dashboard's range selector.
// `from`/`to` are ISO instants; the delta compares the equal-length span just before `from`.
router.get('/throughput', requireAuth, async (req, res) => {
  if (!ACCESS_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const from = new Date(String(req.query.from ?? ''))
    const to = new Date(String(req.query.to ?? ''))
    if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from || (to.getTime() - from.getTime()) > MAX_SPAN_MS) {
      return res.status(400).json({ error: 'invalid_range' })
    }
    res.json({ tiles: await computeThroughput(res.locals.orgId, from, to) })
  } catch (err) {
    console.error('[daily-review throughput]', err)
    res.status(400).json({ error: 'throughput_failed' })
  }
})

export default router
