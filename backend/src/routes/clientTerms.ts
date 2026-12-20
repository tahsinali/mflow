import { Router } from 'express'
import ClientTerms, { CLIENT_CHANNELS } from '../models/ClientTerms'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Challan from '../models/Challan'
import { requireAuth, hasRole } from '../middleware/auth'

// Per-client AR payment terms + billing email (Company Admin). Read: any authed user. Edit: managers.
const router = Router()
const EDIT_ROLES = ['plant_manager', 'ops_manager']
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Every known client (from SKU mappings + challans we've dispatched to) with its current terms.
// Unset clients default to 0-day terms, no email, reminders off — so the editor renders a full list.
router.get('/', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId
  const [configured, mappings, challans] = await Promise.all([
    ClientTerms.find({ orgId }).lean(),
    ClientSkuMapping.find({ orgId }).select('clientGstin clientName').lean(),
    Challan.find({ orgId }).select('clientGstin clientName').lean(),
  ])
  const nameByGstin = new Map<string, string>()
  for (const m of [...mappings, ...challans]) {
    const g = String((m as any).clientGstin ?? '')
    if (g && !nameByGstin.has(g)) nameByGstin.set(g, ((m as any).clientName as string) ?? '')
  }
  const cfgByGstin = new Map(configured.map(c => [String(c.clientGstin), c]))
  for (const c of configured) if (c.clientName) nameByGstin.set(String(c.clientGstin), c.clientName as string)
  const clients = [...nameByGstin.entries()]
    .filter(([g]) => g)
    .map(([clientGstin, clientName]) => {
      const c = cfgByGstin.get(clientGstin)
      return {
        clientGstin, clientName,
        shortName: c?.shortName ?? '',
        customerCode: c?.customerCode ?? '',
        address: c?.address ?? '',
        placeOfSupply: c?.placeOfSupply ?? '',
        stateName: c?.stateName ?? '',
        pin: c?.pin ?? '',
        paymentTermsDays: c?.paymentTermsDays ?? 0,
        actualPaymentDays: c?.actualPaymentDays ?? null,
        billingEmail: c?.billingEmail ?? '',
        sendReminders: c?.sendReminders ?? false,
        channel: c?.channel ?? null,
        dispatchDaysFromPoDate: c?.dispatchDaysFromPoDate ?? null,
      }
    })
    .sort((a, b) => (a.clientName || '').localeCompare(b.clientName || ''))
  res.json({ clients })
})

router.put('/', requireAuth, async (req, res) => {
  if (!EDIT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const b = req.body ?? {}
  const clientGstin = typeof b.clientGstin === 'string' ? b.clientGstin.trim() : ''
  if (!clientGstin) return res.status(400).json({ error: 'client_required' })
  const set: Record<string, unknown> = { createdBy: res.locals.uid }
  if (typeof b.clientName === 'string' && b.clientName.trim()) set.clientName = b.clientName.trim()
  if (b.shortName !== undefined) set.shortName = String(b.shortName ?? '').trim()
  // Printed on every tax invoice we issue this client, so it is stored verbatim (upper-cased, since
  // that is how the codes read: C006) and left null when blank rather than becoming an empty string.
  // Free text, stored verbatim and nulled when blank — these print on a tax invoice, so an empty
  // string masquerading as a value would show as a blank line rather than an obvious gap.
  for (const k of ['address', 'placeOfSupply', 'stateName', 'pin'] as const) {
    if (b[k] !== undefined) {
      const v = String(b[k] ?? '').trim()
      if (v.length > 200) return res.status(400).json({ error: 'invalid_value', field: k })
      set[k] = v || null
    }
  }
  if (b.customerCode !== undefined) {
    const code = String(b.customerCode ?? '').trim().toUpperCase()
    if (code.length > 16) return res.status(400).json({ error: 'invalid_customer_code' })
    set.customerCode = code || null
  }
  if (b.paymentTermsDays !== undefined) {
    const d = Number(b.paymentTermsDays)
    if (!Number.isInteger(d) || d < 0 || d > 365) return res.status(400).json({ error: 'invalid_terms' })
    set.paymentTermsDays = d
  }
  if (b.actualPaymentDays !== undefined) {
    const raw = b.actualPaymentDays
    if (raw === null || raw === '') set.actualPaymentDays = null      // blank = follow the agreed terms
    else {
      const d = Number(raw)
      if (!Number.isInteger(d) || d < 0 || d > 365) return res.status(400).json({ error: 'invalid_actual_days' })
      set.actualPaymentDays = d
    }
  }
  if (b.dispatchDaysFromPoDate !== undefined) {
    const raw = b.dispatchDaysFromPoDate
    if (raw === null || raw === '') set.dispatchDaysFromPoDate = null      // blank = no rule
    else {
      const d = Number(raw)
      if (!Number.isInteger(d) || d < 0 || d > 60) return res.status(400).json({ error: 'invalid_dispatch_days' })
      set.dispatchDaysFromPoDate = d
    }
  }
  if (b.billingEmail !== undefined) {
    const e = String(b.billingEmail ?? '').trim().toLowerCase()
    if (e && !EMAIL.test(e)) return res.status(400).json({ error: 'invalid_email' })
    set.billingEmail = e
  }
  if (b.sendReminders !== undefined) set.sendReminders = !!b.sendReminders
  if (b.channel !== undefined) {
    const ch = b.channel === null || b.channel === '' ? null : String(b.channel)
    if (ch !== null && !(CLIENT_CHANNELS as readonly string[]).includes(ch)) return res.status(400).json({ error: 'invalid_channel' })
    set.channel = ch
  }
  await ClientTerms.findOneAndUpdate({ orgId: res.locals.orgId, clientGstin }, { $set: set }, { upsert: true })
  res.json({ ok: true })
})

export default router
