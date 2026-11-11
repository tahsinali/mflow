import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import BlinkitSession from '../models/BlinkitSession'
import { runBlinkitPulse, runBlinkitPulseAllOrgs } from '../services/blinkitPulse'

// The daily Blinkit sales pulse (services/blinkitPulse.ts). Same two-caller shape as the other sweeps:
//   1. Cloud Scheduler with x-cron-secret → every enabled org, once a day.
//   2. A plant manager → their own org, on demand. `force=1` re-sends a pulse already sent today.
// A run can take a few minutes when the Blinkit login has lapsed (it waits for the OTP email), so the
// Scheduler job needs an attempt deadline above that.

const router = Router()
const ROLES = ['plant_manager']

router.post('/run', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await runBlinkitPulseAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
    res.json(await runBlinkitPulse(res.locals.orgId, { force: req.query.force === '1' }))
  })
})

// Where the job stands — never the tokens or a pending code.
router.get('/status', requireAuth, async (req, res) => {
  if (!ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const s = await BlinkitSession.findOne({ orgId: res.locals.orgId })
    .select('accessExpiresAt refreshExpiresAt lastLoginAt otpRequestedAt lastPulseDay lastRun runningSince entityId').lean() as any
  res.json({
    connected: !!s?.entityId,
    accessExpiresAt: s?.accessExpiresAt ?? null, refreshExpiresAt: s?.refreshExpiresAt ?? null,
    lastLoginAt: s?.lastLoginAt ?? null, otpRequestedAt: s?.otpRequestedAt ?? null,
    lastPulseDay: s?.lastPulseDay ?? null, running: !!s?.runningSince, lastRun: s?.lastRun ?? null,
  })
})

export default router
