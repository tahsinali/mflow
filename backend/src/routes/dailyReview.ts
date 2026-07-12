import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeDailyReview } from '../services/dailyReview'

const router = Router()
const ACCESS_ROLES = ['analyst', 'plant_manager', 'ops_manager']
const DAILY_REVIEW_VALUE_ROLES = ['plant_manager']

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

export default router
