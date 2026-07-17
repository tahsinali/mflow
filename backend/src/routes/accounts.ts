import { Router, Response } from 'express'
import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildCashflow, type FlowEntry } from '../services/cashflow'
import { settleEntry, unsettleEntry } from '../services/accountEntries'
import { financeSweep, financeSweepAllOrgs } from '../services/financeDigest'

// Operational AR/AP read + settle surface. Pure ₹ → plant_manager only.
const router = Router()
const pm = (res: Response) => hasRole(res, 'plant_manager')

// GET /accounts/cashflow?weeks=8 — the forward weekly money-in/out timeline + projected balance.
router.get('/cashflow', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const weeks = Math.min(26, Math.max(1, Number(req.query.weeks) || 8))
    const [entries, org] = await Promise.all([
      AccountEntry.find({ orgId, status: { $in: ['open', 'committed'] } }).select('type status amount dueDate').lean(),
      Organization.findOne({ slug: orgId }).select('settings').lean(),
    ])
    const s = (org as any)?.settings ?? {}
    const asOf = s.cashOnHandAsOf ? new Date(s.cashOnHandAsOf) : new Date()
    const flow: FlowEntry[] = entries.map((e: any) => ({ type: e.type, status: e.status, amount: e.amount ?? 0, dueDate: e.dueDate ? new Date(e.dueDate) : null }))
    res.json(buildCashflow(flow, { balance: s.cashOnHand ?? 0, asOf }, new Date(), weeks))
  } catch (err) {
    console.error('[cashflow]', err); res.status(400).json({ error: 'cashflow_failed' })
  }
})

// Outstanding + recently-settled lists (open/committed first, then settled), newest due first.
async function listEntries(orgId: string, type: 'receivable' | 'payable') {
  return AccountEntry.find({ orgId, type, status: { $in: ['open', 'committed', 'settled'] } })
    .sort({ status: 1, dueDate: 1, updatedAt: -1 }).limit(500).lean()
}
router.get('/receivables', requireAuth, async (_req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  res.json({ entries: await listEntries(res.locals.orgId, 'receivable') })
})
router.get('/payables', requireAuth, async (_req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  res.json({ entries: await listEntries(res.locals.orgId, 'payable') })
})

router.post('/:id/settle', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : undefined
  if (!(await settleEntry(res, String(req.params.id), note))) return res.status(409).json({ error: 'not_settleable' })
  res.json({ ok: true })
})
router.post('/:id/unsettle', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!(await unsettleEntry(res, String(req.params.id)))) return res.status(409).json({ error: 'not_unsettleable' })
  res.json({ ok: true })
})

// PATCH /accounts/opening-balance { cashOnHand, asOf: 'YYYY-MM-DD' } — the manual cash-on-hand anchor.
router.patch('/opening-balance', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  const bal = Number(req.body?.cashOnHand)
  if (!Number.isFinite(bal)) return res.status(400).json({ error: 'invalid_value' })
  const raw = typeof req.body?.asOf === 'string' ? req.body.asOf : ''
  const asOf = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T00:00:00.000Z') : new Date()
  await Organization.findOneAndUpdate({ slug: res.locals.orgId }, { $set: { 'settings.cashOnHand': bal, 'settings.cashOnHandAsOf': asOf } })
  res.json({ ok: true, cashOnHand: bal, asOf: asOf.toISOString() })
})

// POST /accounts/sweep — the daily reminder run. Mirrors /compliance/sweep: a cron secret sweeps all
// orgs (internal digest + client dunning); a plant_manager can trigger their own org manually.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await financeSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
    res.json(await financeSweep(res.locals.orgId))
  })
})

export default router
