import { Router } from 'express'
import { requireAuth, hasRole, hasWorkflowMoneyAccess } from '../middleware/auth'
import { computePurchasingReport, computePendingActions } from '../services/purchasingReport'

const router = Router()

// The consolidated Raise/Approve PO page (history + pending badges) is open to the roles that raise
// or receive POs (plant + inventory managers + supervisors + ops for consumables). ₹ cost figures on
// top of that are plant-manager-only, matching money gating everywhere else — enforced via `money`.
const PO_ROLES = ['plant_manager', 'inventory_manager', 'supervisor', 'ops_manager', 'quality_manager']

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
      money: hasWorkflowMoneyAccess(res), // raising/approving a PO is workflow ₹ — see middleware/auth
    })
    res.json(report)
  } catch (err) {
    console.error('[purchasing pos]', err)
    res.status(400).json({ error: 'purchasing_report_failed' })
  }
})

// GET /purchasing/pending — outstanding-action badges for the Raise/Approve PO page.
// Returns what the CALLER can act on: approvals only for the plant manager, receipts only for stock
// managers (plant + inventory). Counts are org-wide and window-independent so nothing is missed.
router.get('/pending', requireAuth, async (_req, res) => {
  if (!PO_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const canApprove = hasRole(res, 'plant_manager')
    const canReceive = ['plant_manager', 'inventory_manager', 'quality_manager'].some(r => hasRole(res, r))
    const empty = { total: 0, byKind: {} }
    const actions = await computePendingActions(res.locals.orgId)
    res.json({
      canApprove,
      canReceive,
      pendingApproval: canApprove ? actions.pendingApproval : empty,
      awaitingReceipt: canReceive ? actions.awaitingReceipt : empty,
    })
  } catch (err) {
    console.error('[purchasing pending]', err)
    res.status(400).json({ error: 'purchasing_pending_failed' })
  }
})

export default router
