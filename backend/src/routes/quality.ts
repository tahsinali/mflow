import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { qcNotTestedDigest, qcNotTestedDigestAllOrgs } from '../services/qcDigest'

const router = Router()

// End-of-day QC integrity digest — raises one consolidated "X of Y testing tasks were not performed"
// alarm for the day. Two callers (mirrors /watchtower/sweep):
//   1. Cron: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` → run for all orgs (schedule this
//      once daily at end of day IST).
//   2. Manager (no cron secret): a valid Firebase token + manager role → run for their org (manual).
router.post('/qc-digest', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await qcNotTestedDigestAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager') && !hasRole(res, 'quality_manager')) {
      res.status(403).json({ error: 'forbidden' })
      return
    }
    res.json(await qcNotTestedDigest(res.locals.orgId))
  })
})

export default router
