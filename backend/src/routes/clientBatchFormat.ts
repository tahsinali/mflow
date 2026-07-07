import { Router } from 'express'
import ClientBatchFormat from '../models/ClientBatchFormat'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { requireAuth, hasRole } from '../middleware/auth'

// Per-client batch-code format config (W4g). Read: any authed user. Edit: managers.
const router = Router()
const EDIT_ROLES = ['plant_manager', 'ops_manager']

// Every known client (distinct from the SKU mappings) with its current format — unset clients default
// to 'millstory'. Gives the Company Admin editor a self-contained list to render.
router.get('/', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId
  const [configured, mappings] = await Promise.all([
    ClientBatchFormat.find({ orgId }).select('clientGstin clientName format').lean(),
    ClientSkuMapping.find({ orgId }).select('clientGstin clientName').lean(),
  ])
  const fmtByGstin = new Map(configured.map(c => [String(c.clientGstin), c.format as string]))
  const nameByGstin = new Map<string, string>()
  for (const m of mappings) if (m.clientGstin && !nameByGstin.has(String(m.clientGstin))) nameByGstin.set(String(m.clientGstin), (m.clientName as string) ?? '')
  for (const c of configured) if (c.clientName) nameByGstin.set(String(c.clientGstin), c.clientName as string)
  const clients = [...nameByGstin.entries()]
    .map(([clientGstin, clientName]) => ({ clientGstin, clientName, format: fmtByGstin.get(clientGstin) ?? 'millstory' }))
    .sort((a, b) => (a.clientName || '').localeCompare(b.clientName || ''))
  res.json({ clients })
})

router.put('/', requireAuth, async (req, res) => {
  if (!EDIT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const clientName = typeof req.body?.clientName === 'string' ? req.body.clientName.trim() : undefined
  const format = req.body?.format === 'noice' ? 'noice' : 'millstory'
  if (!clientGstin) return res.status(400).json({ error: 'client_required' })
  await ClientBatchFormat.findOneAndUpdate(
    { orgId: res.locals.orgId, clientGstin },
    { $set: { format, ...(clientName ? { clientName } : {}), createdBy: res.locals.uid } },
    { upsert: true })
  res.json({ ok: true })
})

export default router
