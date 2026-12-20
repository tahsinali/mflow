import { Router, Response } from 'express'
import AccountEntry from '../models/AccountEntry'
import Challan from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import ImportedInvoice from '../models/ImportedInvoice'
import Organization from '../models/Organization'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { buildCashflow, type FlowEntry } from '../services/cashflow'
import { attachExpectedAmounts } from '../services/receivableExpected'
import { settleEntry, unsettleEntry } from '../services/accountEntries'
import { financeSweep, financeSweepAllOrgs } from '../services/financeDigest'
import { creditNoteSweep, creditNoteSweepAllOrgs } from '../services/creditNoteSweep'
import { expectedDraftOutflows, istMonth } from '../services/recurringExpenses'

// Operational AR/AP read + settle surface. Pure ₹ → money roles (plant_manager or accountant).
const router = Router()
const money = (res: Response) => hasMoneyAccess(res)

// When each open receivable should actually land: dispatch + the days that client really takes to pay (Client Setup →
// "Usually pays in"), instead of the agreed terms. Read-time only — the stored dueDate stays the agreed one, so reminders,
// the cash digest and B2B Billing are untouched. Undated rows (GRN credits, credit notes) and clients with no figure keep
// what they had. The agreed date is returned as agreedDueDate so the Ledger can show both.
async function useActualPaymentDays(orgId: string, entries: any[]): Promise<void> {
  const terms = await ClientTerms.find({ orgId, actualPaymentDays: { $ne: null } }).select('clientGstin actualPaymentDays').lean() as any[]
  const days = new Map(terms.map(t => [String(t.clientGstin), Number(t.actualPaymentDays)]))
  for (const e of entries) {
    if (e.type !== 'receivable' || e.status !== 'open' || !e.dueDate || !e.issuedAt) continue
    const d = days.get(String(e.party?.gstin ?? ''))
    if (d == null) continue
    e.agreedDueDate = e.dueDate
    e.dueDate = new Date(new Date(e.issuedAt).getTime() + d * 24 * 60 * 60 * 1000)
  }
}

// GET /accounts/cashflow?weeks=8 — the forward weekly money-in/out timeline + projected balance.
router.get('/cashflow', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const weeks = Math.min(26, Math.max(1, Number(req.query.weeks) || 8))
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean()
    const s = (org as any)?.settings ?? {}
    const asOf = s.cashOnHandAsOf ? new Date(s.cashOnHandAsOf) : new Date()
    // Open/committed entries drive the forward projection; settled expenses logged after the
    // anchor date decrement the current balance (real cash already spent from the business account).
    const entries = await AccountEntry.find({
      orgId,
      $or: [
        { status: { $in: ['open', 'committed'] } },
        { 'source.kind': 'expense', status: 'settled', settledAt: { $gt: asOf } },
      ],
    }).select('type status amount dueDate issuedAt party.gstin source.kind source.id settledAt').sort({ dueDate: 1, updatedAt: -1 }).lean()
    await Promise.all([useActualPaymentDays(orgId, entries), attachExpectedAmounts(orgId, entries)])
    const flow: FlowEntry[] = entries.map((e: any) => ({
      type: e.type, status: e.status, amount: e.expectedAmount ?? e.amount ?? 0,
      dueDate: e.dueDate ? new Date(e.dueDate) : null,
      sourceKind: e.source?.kind, settledAt: e.settledAt ? new Date(e.settledAt) : null,
    }))
    // Recurring "expected" drafts for the current + next IST month seed the projection as upcoming out.
    const now = new Date()
    const thisM = istMonth(now)
    const nextM = istMonth(new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000))
    const expected = await expectedDraftOutflows(orgId, [...new Set([thisM, nextM])])
    res.json(buildCashflow(flow, { balance: s.cashOnHand ?? 0, asOf }, now, weeks, expected))
  } catch (err) {
    console.error('[cashflow]', err); res.status(400).json({ error: 'cashflow_failed' })
  }
})

// Every outstanding entry, plus the recently settled ones (due in the last 90 days, or settled in them when there is
// no due date), newest first. Settled rows used to share one 500-row cap with the open ones, oldest due first, so
// once the books grew a payment made last week (MS001381, Nov 2026) fell off the list.
const RECENT_SETTLED_DAYS = 90
async function listEntries(orgId: string, type: 'receivable' | 'payable') {
  const since = new Date(Date.now() - RECENT_SETTLED_DAYS * 24 * 60 * 60 * 1000)
  const [outstanding, settled] = await Promise.all([
    AccountEntry.find({ orgId, type, status: { $in: ['open', 'committed'] } }).sort({ dueDate: 1, updatedAt: -1 }).lean(),
    AccountEntry.find({ orgId, type, status: 'settled', $or: [{ dueDate: { $gte: since } }, { dueDate: null, settledAt: { $gte: since } }] })
      .sort({ dueDate: -1, settledAt: -1 }).limit(1000).lean(),
  ])
  return [...outstanding, ...settled]
}

// Enrich each challan-sourced receivable with the real dispatch context (dispatch date, dispatched
// quantity, and the customer PO numbers the shipment fulfilled) by joining back to its Challan. Done
// at read time so existing ledger rows need no backfill; payables (material_po source) are untouched.
async function attachDispatchContext(orgId: string, entries: any[]): Promise<void> {
  // Invoices made outside MFlow (the old sheet): invoice no., PO and the dispatch date the sheet gives (else the invoice date).
  const impIds = entries.filter(e => e.source?.kind === 'imported_invoice' && e.source?.id).map(e => e.source.id)
  if (impIds.length) {
    const imps = new Map(((await ImportedInvoice.find({ orgId, _id: { $in: impIds } }).select('invoiceNo poNumber dispatchDate dispatchDateSource').lean()) as any[]).map(i => [String(i._id), i]))
    for (const e of entries) {
      const i = e.source?.kind === 'imported_invoice' ? imps.get(String(e.source.id)) : null
      if (i) e.dispatch = {
        dispatchedAt: i.dispatchDate ? new Date(`${i.dispatchDate}T00:00:00+05:30`).toISOString() : null,
        dispatchDateAssumed: i.dispatchDateSource !== 'sheet',   // no dispatch date in the sheet → the invoice date
        invoiceNo: i.invoiceNo, poNumbers: i.poNumber ? [i.poNumber] : [], units: 0, cartons: 0, weightKg: 0,
      }
    }
  }
  const ids = entries.filter(e => e.source?.kind === 'challan' && e.source?.id).map(e => e.source.id)
  if (ids.length === 0) return
  const challans = await Challan.find({ orgId, _id: { $in: ids } })
    .select('dispatchedAt poNumbers lines externalInvoiceNo').lean() as any[]
  const byId = new Map(challans.map(c => [String(c._id), c]))
  for (const e of entries) {
    if (e.source?.kind !== 'challan') continue
    const c = byId.get(String(e.source.id))
    if (!c) continue
    let units = 0, cartons = 0, weightKg = 0
    for (const l of (c.lines ?? [])) {
      units += Number(l.dispatchedUnits) || 0
      cartons += Number(l.dispatchedCartons) || 0
      weightKg += Number(l.dispatchedWeightKg) || 0
    }
    e.dispatch = {
      dispatchedAt: c.dispatchedAt ? new Date(c.dispatchedAt).toISOString() : null,
      invoiceNo: c.externalInvoiceNo || null,
      poNumbers: Array.isArray(c.poNumbers) ? c.poNumbers.filter(Boolean) : [],
      units: Math.round(units * 100) / 100,
      cartons: Math.round(cartons * 100) / 100,
      weightKg: Math.round(weightKg * 100) / 100,
    }
  }
}

router.get('/receivables', requireAuth, async (_req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  const entries = await listEntries(res.locals.orgId, 'receivable')
  await Promise.all([useActualPaymentDays(res.locals.orgId, entries), attachExpectedAmounts(res.locals.orgId, entries)])
  await attachDispatchContext(res.locals.orgId, entries)
  res.json({ entries })
})
router.get('/payables', requireAuth, async (_req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  res.json({ entries: await listEntries(res.locals.orgId, 'payable') })
})

router.post('/:id/settle', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : undefined
  if (!(await settleEntry(res, String(req.params.id), note))) return res.status(409).json({ error: 'not_settleable' })
  res.json({ ok: true })
})
router.post('/:id/unsettle', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  if (!(await unsettleEntry(res, String(req.params.id)))) return res.status(409).json({ error: 'not_unsettleable' })
  res.json({ ok: true })
})

// PATCH /accounts/opening-balance { cashOnHand, asOf: 'YYYY-MM-DD' } — the manual cash-on-hand anchor.
router.patch('/opening-balance', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  const bal = Number(req.body?.cashOnHand)
  if (!Number.isFinite(bal)) return res.status(400).json({ error: 'invalid_value' })
  const raw = typeof req.body?.asOf === 'string' ? req.body.asOf : ''
  const asOf = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T00:00:00.000Z') : new Date()
  await Organization.findOneAndUpdate({ slug: res.locals.orgId }, { $set: { 'settings.cashOnHand': bal, 'settings.cashOnHandAsOf': asOf } })
  res.json({ ok: true, cashOnHand: bal, asOf: asOf.toISOString() })
})

// POST /accounts/sweep — the daily reminder run. Mirrors /compliance/sweep: a cron secret sweeps all
// orgs; a plant_manager can trigger their own org manually. Sends the consolidated internal cash digest
// (one email per org: overdue + due-next-7-days, both sides). The old per-item "update the ledger"
// nudges were removed — the digest already lists every overdue entry.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  // The credit-note aging sweep rides this same daily cron (no separate Scheduler job). Isolated so a failure
  // there can never cost the cash digest.
  const cnSweep = (fn: () => Promise<unknown>) => fn().catch(err => { console.error('[accounts/sweep] credit-note sweep failed', err); return { error: 'credit_note_sweep_failed' } })
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    const results = await financeSweepAllOrgs()
    res.json({ results, creditNotes: await cnSweep(() => creditNoteSweepAllOrgs()) })
    return
  }
  requireAuth(req, res, async () => {
    if (!money(res)) return res.status(403).json({ error: 'forbidden' })
    const result = await financeSweep(res.locals.orgId)
    res.json({ ...result, creditNotes: await cnSweep(() => creditNoteSweep(res.locals.orgId)) })
  })
})

export default router
