import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { listPriceDiscrepancies, acceptPoPrice, keepMasterPrice, listPriceChanges } from '../services/priceDiscrepancies'

const router = Router()
// Settling a price writes the rate the business sells at — a manager's call, same gate as the rest of
// the client/SKU configuration.
const ROLES = ['plant_manager', 'ops_manager']
const gate = (res: any) => ROLES.some(r => hasRole(res, r))

router.get('/', requireAuth, async (_req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  res.json({ rows: await listPriceDiscrepancies(res.locals.orgId) })
})

router.post('/resolve', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const clientSku = typeof req.body?.clientSku === 'string' ? req.body.clientSku.trim() : ''
  const action = req.body?.action
  if (!clientGstin || !clientSku) return res.status(400).json({ error: 'invalid_value' })

  if (action === 'accept_po') {
    const poPrice = Number(req.body?.poPrice)
    if (!Number.isFinite(poPrice) || poPrice < 0) return res.status(400).json({ error: 'invalid_price' })
    const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : null
    if (!(await acceptPoPrice(res.locals.orgId, clientGstin, clientSku, poPrice, res.locals.uid, poNumber))) {
      return res.status(404).json({ error: 'sku_not_found' })
    }
    return res.json({ ok: true, masterPrice: poPrice })
  }
  if (action === 'keep_master') {
    if (!(await keepMasterPrice(res.locals.orgId, clientGstin, clientSku, res.locals.uid))) {
      return res.status(404).json({ error: 'sku_not_found' })
    }
    return res.json({ ok: true })
  }
  return res.status(400).json({ error: 'invalid_action' })
})

// One SKU's price history — what it was, what it became, who moved it and why.
router.get('/history', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const clientGstin = String(req.query.clientGstin ?? '').trim()
  const clientSku = String(req.query.clientSku ?? '').trim()
  if (!clientGstin || !clientSku) return res.status(400).json({ error: 'invalid_value' })
  res.json({ rows: await listPriceChanges(res.locals.orgId, clientGstin, clientSku) })
})

export default router
