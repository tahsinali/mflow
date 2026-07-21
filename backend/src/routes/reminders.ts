import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { receiptReminderSweep, runReceiptReminderSweepAllOrgs } from '../services/receiptReminderSweep'

// Daily receipt/GRN/inspection reminder sweep. Triggered like every other email-sending sweep (finance,
// lab, compliance): a Cloud Scheduler POST carrying x-cron-secret runs every org once a day. It is
// deliberately NOT on the boot-time setInterval — this service is scale-to-zero Cloud Run, so a boot sweep
// would re-send reminder emails on every cold start (unlike the idempotent flag/read-only sweeps that can
// safely run at boot). Same two-caller shape as the compliance/QC/lab sweeps.
//   1. Cron (Cloud Scheduler sends x-cron-secret) → every org.
//   2. A manager with a valid token → their own org, on demand (also the manual test hook).

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'ops_manager', 'inventory_manager']

router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await runReceiptReminderSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
    res.json(await receiptReminderSweep(res.locals.orgId))
  })
})

export default router
