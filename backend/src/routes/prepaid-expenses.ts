import { Router, Response } from 'express'
import mongoose from 'mongoose'
import PrepaidExpense from '../models/PrepaidExpense'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { pickPhotos } from '../services/compliance'
import { upsertSettledCashOutForPrepaidExpense, cancelEntryForSource } from '../services/accountEntries'
import { notifyPrepaidExpenseEvent } from '../services/prepaidExpenseNotify'
import { DEFAULT_EXPENSE_CATEGORIES } from './reimbursements'

// Pre-paid business expenses — cash already spent from the business account when the team received or
// shipped goods (courier, porter, transport, packing labour). Supervisors + managers LOG them (a photo
// is mandatory); a plant_manager VERIFIES / sends back / rejects (accounting is notified by email).
// There is NO approval-before-payment and NO mark-paid — the money already left. Logging posts one
// already-settled cash-out to the AP ledger (party = the payee); reject/withdraw cancels it. One
// evolving record per expense; every transition is appended to `history` under an atomic
// status-conditioned update. `total` is always recomputed here — never trusted from the body. ₹ is
// self-scoped: a logger sees only their own; a plant_manager sees all.

const router = Router()
const pm = (res: Response) => hasRole(res, 'plant_manager')

// Who may log a pre-paid expense: supervisors + all manager roles.
const LOGGER_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor']
const canLog = (res: Response) => (res.locals.roles as string[]).some(r => LOGGER_ROLES.includes(r))

// ── line building ────────────────────────────────────────────────────────────
// Validate structure, snapshot the category label from the org's live config, normalise receipts, and
// (on submit) enforce the per-line receipt-or-escape-hatch rule. Throws a plain Error whose message is
// an opaque client code.
class LineError extends Error {}

function buildLines(rawLines: unknown, categories: { key: string; label: string }[], uid: string, requireReceipts: boolean) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) throw new LineError('lines_required')
  if (rawLines.length > 50) throw new LineError('too_many_lines')
  const byKey = new Map(categories.map(c => [c.key, c.label]))
  const lines = rawLines.map((raw: any) => {
    const categoryKey = String(raw?.categoryKey ?? '').trim()
    const label = byKey.get(categoryKey)
    if (!label) throw new LineError('unknown_category')
    const amount = Number(raw?.amount)
    if (!Number.isFinite(amount) || amount < 0) throw new LineError('invalid_amount')
    const d = raw?.expenseDate ? new Date(raw.expenseDate) : null
    if (!d || isNaN(d.getTime())) throw new LineError('invalid_date')
    const receipts = pickPhotos(raw?.receipts, uid)
    const noReceipt = raw?.noReceipt === true
    const noReceiptReason = typeof raw?.noReceiptReason === 'string' ? raw.noReceiptReason.trim().slice(0, 300) : ''
    if (requireReceipts && receipts.length === 0 && !(noReceipt && noReceiptReason)) {
      throw new LineError('receipt_required')
    }
    return {
      categoryKey,
      categoryLabel: label,
      description: typeof raw?.description === 'string' ? raw.description.trim().slice(0, 500) : '',
      amount: Math.round(amount * 100) / 100,
      expenseDate: d,
      receipts,
      noReceipt,
      noReceiptReason: noReceipt ? noReceiptReason : '',
    }
  })
  const total = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100
  return { lines, total }
}

async function orgCategories(orgId: string): Promise<{ key: string; label: string; active: boolean }[]> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  const cats = (org?.settings?.expenseCategories ?? []) as any[]
  return cats.length ? cats : DEFAULT_EXPENSE_CATEGORIES
}

const isPilot = (org: any) => org?.settings?.mode === 'pilot'
const PAID_VIA = ['cash', 'bank', 'upi', 'card', 'other', '']
function meta(body: any) {
  return {
    payee: typeof body?.payee === 'string' ? body.payee.trim().slice(0, 200) : '',
    purpose: typeof body?.purpose === 'string' ? body.purpose.trim().slice(0, 500) : '',
    paidVia: PAID_VIA.includes(body?.paidVia) ? body.paidVia : '',
  }
}

function serialize(e: any) {
  return {
    _id: e._id, status: e.status, loggedBy: e.loggedBy, loggedByName: e.loggedByName,
    payee: e.payee, purpose: e.purpose, paidVia: e.paidVia,
    total: e.total, lines: e.lines, history: e.history,
    sendBackReason: e.sendBackReason, rejectReason: e.rejectReason,
    decidedByName: e.decidedByName, decidedAt: e.decidedAt,
    createdAt: e.createdAt, updatedAt: e.updatedAt,
  }
}

// ── categories (shared with reimbursements) ──────────────────────────────────
router.get('/categories', requireAuth, async (_req, res) => {
  const cats = await orgCategories(res.locals.orgId)
  res.json({ categories: cats.filter(c => c.active !== false).map(c => ({ key: c.key, label: c.label })) })
})

// ── reads ────────────────────────────────────────────────────────────────────
router.get('/mine', requireAuth, async (_req, res) => {
  const rows = await PrepaidExpense.find({ orgId: res.locals.orgId, loggedBy: res.locals.uid })
    .sort({ updatedAt: -1 }).limit(200).lean()
  res.json({ expenses: rows.map(serialize) })
})

// Plant-manager verification queue + history. Optional ?status= & ?logger= filters.
router.get('/', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  const q: Record<string, unknown> = { orgId: res.locals.orgId }
  if (typeof req.query.status === 'string' && req.query.status) q.status = req.query.status
  if (typeof req.query.logger === 'string' && req.query.logger) q.loggedBy = req.query.logger
  const rows = await PrepaidExpense.find(q).sort({ updatedAt: -1 }).limit(500).lean()
  res.json({ expenses: rows.map(serialize) })
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const exp = await PrepaidExpense.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!exp) return res.status(404).json({ error: 'not_found' })
  if (!pm(res) && exp.loggedBy !== res.locals.uid) return res.status(403).json({ error: 'forbidden' })
  res.json({ expense: serialize(exp) })
})

// ── create / edit (owner) ────────────────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  try {
    if (!canLog(res)) return res.status(403).json({ error: 'forbidden' })
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const configured = (org?.settings?.expenseCategories ?? []) as any[]
    const cats = configured.length ? configured : DEFAULT_EXPENSE_CATEGORIES
    const { lines, total } = buildLines(req.body?.lines, cats, res.locals.uid, false)
    const exp = await PrepaidExpense.create({
      orgId,
      loggedBy: res.locals.uid,
      loggedByName: res.locals.displayName || '',
      ...meta(req.body),
      status: 'draft',
      lines, total, history: [],
      isTest: isPilot(org),
      createdBy: res.locals.uid,
    })
    res.status(201).json({ ok: true, id: exp._id, expense: serialize(exp.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[prepaid-expense create]', err)
    res.status(400).json({ error: 'create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(req.body?.lines, cats, res.locals.uid, false)
    // Only the owner, only while editable (draft / needs_info).
    const updated = await PrepaidExpense.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] } },
      { $set: { lines, total, ...meta(req.body) } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_editable' })
    res.json({ ok: true, expense: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[prepaid-expense patch]', err)
    res.status(400).json({ error: 'update_failed' })
  }
})

// ── submit / resubmit (owner) — log the expense, post the settled cash-out ─────
router.post('/:id/submit', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const exp = await PrepaidExpense.findOne({
      _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] },
    })
    if (!exp) return res.status(409).json({ error: 'not_submittable' })
    // Re-validate stored lines with the receipt rule enforced; recompute label snapshot + total.
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(exp.get('lines'), cats, res.locals.uid, true)
    const wasNeedsInfo = exp.get('status') === 'needs_info'
    const event = wasNeedsInfo ? 'resubmitted' : 'logged'
    const updated = await PrepaidExpense.findOneAndUpdate(
      { _id: exp._id, status: { $in: ['draft', 'needs_info'] } },
      {
        $set: { status: 'logged', lines, total, sendBackReason: '' },
        $push: { history: { event, by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_submittable' })
    // Post (or refresh) the already-settled cash-out to the AP ledger.
    await upsertSettledCashOutForPrepaidExpense(res.locals.orgId, {
      _id: updated._id, payee: updated.get('payee'), loggedByName: updated.get('loggedByName'),
      total: updated.get('total'), loggedAt: updated.get('createdAt'),
    })
    notifyPrepaidExpenseEvent(res.locals.orgId, updated.toObject() as any, event).catch(() => {})
    res.json({ ok: true, expense: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[prepaid-expense submit]', err)
    res.status(400).json({ error: 'submit_failed' })
  }
})

// ── withdraw (owner) — cancels any posted cash-out ────────────────────────────
router.post('/:id/withdraw', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const updated = await PrepaidExpense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'logged', 'needs_info'] } },
    { $set: { status: 'withdrawn' }, $push: { history: { event: 'withdrawn', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } } },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_withdrawable' })
  await cancelEntryForSource(res.locals.orgId, 'prepaid_expense', updated._id)
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── verify (plant_manager) ────────────────────────────────────────────────────
router.post('/:id/verify', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const now = new Date()
  const updated = await PrepaidExpense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'logged' },
    {
      $set: { status: 'verified', decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now, rejectReason: '' },
      $push: { history: { event: 'verified', by: res.locals.uid, byName: res.locals.displayName || '', at: now } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_verifiable' })
  notifyPrepaidExpenseEvent(res.locals.orgId, updated.toObject() as any, 'verified').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── send back for a fix (plant_manager) ───────────────────────────────────────
router.post('/:id/send-back', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  const updated = await PrepaidExpense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'logged' },
    {
      $set: { status: 'needs_info', sendBackReason: reason },
      $push: { history: { event: 'sent_back', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_sendbackable' })
  notifyPrepaidExpenseEvent(res.locals.orgId, updated.toObject() as any, 'sent_back').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── reject (plant_manager) — cancels the posted cash-out ──────────────────────
router.post('/:id/reject', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  // Rejectable from logged / needs_info / verified (a rare reversal); either way, cancel the cash-out.
  const updated = await PrepaidExpense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['logged', 'needs_info', 'verified'] } },
    {
      $set: { status: 'rejected', rejectReason: reason, decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now },
      $push: { history: { event: 'rejected', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_rejectable' })
  await cancelEntryForSource(res.locals.orgId, 'prepaid_expense', updated._id)
  notifyPrepaidExpenseEvent(res.locals.orgId, updated.toObject() as any, 'rejected').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

export default router
