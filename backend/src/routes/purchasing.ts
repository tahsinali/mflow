import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computePurchasingReport } from '../services/purchasingReport'

const router = Router()

// Purchasing overview shows PO cost figures, so it is gated to the same roles that raise/approve POs
// and already see those costs (plant + inventory managers + supervisors). Money stays out of view for
// everyone else, consistent with the rest of the PO surfaces.
const PO_ROLES = ['plant_manager', 'inventory_manager', 'supervisor']

// GET /purchasing/pos?kind=&from=&to=&vendorId=
// kind: packing | raw | intermediate | whitelabel | all (default all)
// from/to: ISO datetime strings (computed client-side in local IST from the chosen preset)
// vendorId: optional — narrows to one vendor (dropdown options are returned in `vendors`)
router.get('/pos', requireAuth, async (req, res) => {
  if (!PO_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computePurchasingReport(res.locals.orgId, {
      kind: req.query.kind as string | undefined,
      from: req.query.from as string | undefined,
      to: req.query.to as string | undefined,
      vendorId: req.query.vendorId as string | undefined,
    })
    res.json(report)
  } catch (err) {
    console.error('[purchasing pos]', err)
    res.status(400).json({ error: 'purchasing_report_failed' })
  }
})

export default router
