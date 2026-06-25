import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeInventoryValuation } from '../services/inventoryValuation'

const router = Router()

// Inventory valuation report — "cash tied up in stock" by category. Plant + ops managers only.
// Read-only; org-scoped; computed live from the ledgers each call (no snapshots).
// `?asOf=YYYY-MM-DD` reconstructs value as of the end of that IST day; omit it for "now".
router.get('/valuation', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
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
