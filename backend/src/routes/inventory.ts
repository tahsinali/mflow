import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeInventoryValuation } from '../services/inventoryValuation'

const router = Router()

// Inventory valuation report — "cash tied up in stock" by category. Plant + ops managers only.
// Read-only; org-scoped; computed live from the ledgers each call (no snapshots).
router.get('/valuation', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  try {
    res.json(await computeInventoryValuation(res.locals.orgId))
  } catch (err) {
    console.error('[inventory/valuation]', err)
    res.status(500).json({ error: 'valuation_failed' })
  }
})

export default router
