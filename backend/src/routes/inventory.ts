import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeInventoryValuation } from '../services/inventoryValuation'
import { runInventorySweep, runInventorySweepAllOrgs } from '../services/inventorySweep'
import { coverageDigestSweepAllOrgs } from '../services/coverageDigest'

const router = Router()

// Procurement shortage sweep — raises/resolves low_stock alarms. Two auth paths (mirrors watchtower):
//   1. Cron: Cloud Scheduler sends `x-cron-secret: <CRON_SECRET>` → sweep all orgs.
//   2. Manager: valid Firebase token + plant/ops manager → sweep this org.
// The cron path also fires the daily po_uncoverable coverage digest (one email per org listing firm POs
// that can't be filled from stock). Cron-only — never on the manager path or boot interval — so a
// cold-start or a manual click never re-sends it; the daily Scheduler run is the single trigger.
router.post('/shortage-sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    const [shortage, coverage] = await Promise.all([runInventorySweepAllOrgs(), coverageDigestSweepAllOrgs()])
    res.json({ ...shortage, coverage })
    return
  }
  requireAuth(req, res, async () => {
    if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
      res.status(403).json({ error: 'forbidden' })
      return
    }
    res.json(await runInventorySweep(res.locals.orgId))
  })
})

// Inventory valuation report — "cash tied up in stock" by category. Plant manager ONLY:
// ₹ inventory value is money data, gated to plant_manager like all other rupee views.
// Read-only; org-scoped; computed live from the ledgers each call (no snapshots).
// `?asOf=YYYY-MM-DD` reconstructs value as of the end of that IST day; omit it for "now".
router.get('/valuation', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  let asOf: Date | undefined
  if (typeof req.query.asOf === 'string' && req.query.asOf !== '') {
    const d = new Date(req.query.asOf)
    if (isNaN(d.getTime())) {
      res.status(400).json({ error: 'invalid_asOf' })
      return
    }
    asOf = d
  }
  try {
    res.json(await computeInventoryValuation(res.locals.orgId, asOf))
  } catch (err) {
    console.error('[inventory/valuation]', err)
    res.status(500).json({ error: 'valuation_failed' })
  }
})

export default router
