import { Router, Response } from 'express'
import mongoose from 'mongoose'
import Expense from '../models/Expense'
import Organization from '../models/Organization'
import { requireAuth, hasRole, hasMoneyAccess } from '../middleware/auth'
import { pickPhotos } from '../services/compliance'
import { upsertSettledCashOutForExpense, upsertPayableForExpense, settleEntryForSource, cancelEntryForSource } from '../services/accountEntries'
import { notifyExpenseEvent } from '../services/expenseNotify'
import { DEFAULT_EXPENSE_CATEGORIES, usableForKind } from './reimbursements'
import RecurringExpense from '../models/RecurringExpense'
import { ensureMonthlyDrafts, istMonth } from '../services/recurringExpenses'

// Business expenses — cash already spent from the business account when the team received or
// shipped goods (courier, porter, transport, packing labour). Supervisors + managers LOG them (a photo
// is mandatory); a plant_manager VERIFIES / sends back / rejects (accounting is notified by email).
// There is NO approval-before-payment and NO mark-paid — the money already left. Logging posts one
// already-settled cash-out to the AP ledger (party = the payee); reject/withdraw cancels it. One
// evolving record per expense; every transition is appended to `history` under an atomic
// status-conditioned update. `total` is always recomputed here — never trusted from the body. ₹ is
// self-scoped: a logger sees only their own; a plant_manager sees all.

const router = Router()
// Verify/reject/mark-paid ACTIONS + trusted-at-entry = money roles (plant_manager or accountant) only.
const canVerify = (res: Response) => hasMoneyAccess(res)
// Read the full queue/register without acting on it: money roles, plus analyst (2026-08-19) — an
// expense is money OUT, which analyst's income/expense split shows read-only, same idea as
// Reimbursements/Materials Waste. Never grants verify/reject/mark-paid — those stay canVerify-only.
const canViewAll = (res: Response) => canVerify(res) || hasRole(res, 'analyst')

// Who may log an expense: supervisors + all manager roles + the books role + analyst.
const LOGGER_ROLES = ['plant_manager', 'ops_manager', 'accountant', 'quality_manager', 'inventory_manager', 'supervisor', 'analyst']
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
  const list = cats.length ? cats : DEFAULT_EXPENSE_CATEGORIES
  return list.filter(c => usableForKind(c, 'expense'))
}

const isPilot = (org: any) => org?.settings?.mode === 'pilot'
const PAID_VIA = ['cash', 'bank', 'upi', 'card', 'other', '']
function meta(body: any) {
  const str = (v: any, n: number) => typeof v === 'string' ? v.trim().slice(0, n) : ''
  return {
    payee: str(body?.payee, 200),
    purpose: str(body?.purpose, 500),
    paidVia: PAID_VIA.includes(body?.paidVia) ? body.paidVia : '',
    clientGstin: str(body?.clientGstin, 20),
    clientName: str(body?.clientName, 200),
  }
}

// Payment timing. Only money roles (plant_manager/accountant) may enter an owed-later bill; everyone
// else's expense is 'paid' (cash already out). A 'due' bill carries the user-supplied due date.
function timing(body: any, res: Response): { paymentTiming: 'paid' | 'due'; dueDate: Date | null } {
  const wantsDue = body?.paymentTiming === 'due' && hasMoneyAccess(res)
  if (!wantsDue) return { paymentTiming: 'paid', dueDate: null }
  const raw = typeof body?.dueDate === 'string' ? body.dueDate : ''
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T00:00:00.000Z') : null
  return { paymentTiming: 'due', dueDate: d }
}

function serialize(e: any) {
  return {
    _id: e._id, status: e.status, loggedBy: e.loggedBy, loggedByName: e.loggedByName,
    payee: e.payee, purpose: e.purpose, paidVia: e.paidVia,
    paymentTiming: e.paymentTiming ?? 'paid', dueDate: e.dueDate ?? null, paidDate: e.paidDate ?? null,
    source: e.source ?? 'manual', recurringId: e.recurringId ?? null,
    clientGstin: e.clientGstin ?? '', clientName: e.clientName ?? '',
    total: e.total, lines: e.lines, history: e.history,
    sendBackReason: e.sendBackReason, rejectReason: e.rejectReason,
    decidedByName: e.decidedByName, decidedAt: e.decidedAt,
    createdAt: e.createdAt, updatedAt: e.updatedAt,
  }
}

const serializeTemplate = (t: any) => ({
  _id: t._id, label: t.label, categoryKey: t.categoryKey, defaultAmount: t.defaultAmount,
  dayOfMonth: t.dayOfMonth, defaultTiming: t.defaultTiming, active: t.active,
})

// ── categories (shared with reimbursements) ──────────────────────────────────
router.get('/categories', requireAuth, async (_req, res) => {
  const cats = await orgCategories(res.locals.orgId)
  res.json({ categories: cats.filter(c => c.active !== false).map(c => ({ key: c.key, label: c.label })) })
})

// ── recurring: "expected this month" drafts + template list (static paths BEFORE /:id) ────────────
router.get('/expected', requireAuth, async (req, res) => {
  if (!canViewAll(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : istMonth(new Date())
  const drafts = await ensureMonthlyDrafts(res.locals.orgId, month)
  res.json({ month, expenses: drafts.map(serialize) })
})
router.get('/recurring-templates', requireAuth, async (_req, res) => {
  if (!canViewAll(res)) return res.status(403).json({ error: 'forbidden' })
  const rows = await RecurringExpense.find({ orgId: res.locals.orgId }).sort({ label: 1 }).lean()
  res.json({ templates: rows.map(serializeTemplate) })
})

// Money-out this month, grouped by category (recorded expenses only). ?month=YYYY-MM (default: this
// IST month). Sums each line whose expenseDate falls in the month. The seed for SP2/SP3.
router.get('/monthly-totals', requireAuth, async (req, res) => {
  if (!canViewAll(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : istMonth(new Date())
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)  // first of next month (UTC)
  const rows = await Expense.find({ orgId: res.locals.orgId, status: { $in: ['logged', 'verified'] } })
    .select('lines paymentTiming').lean() as any[]
  const byKey = new Map<string, { categoryKey: string; categoryLabel: string; total: number }>()
  let total = 0
  for (const e of rows) {
    for (const l of (e.lines ?? [])) {
      const d = l.expenseDate ? new Date(l.expenseDate) : null
      if (!d || d < start || d >= end) continue
      const amt = Number(l.amount) || 0
      const cur = byKey.get(l.categoryKey) ?? { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel, total: 0 }
      cur.total += amt; byKey.set(l.categoryKey, cur)
      total += amt
    }
  }
  const byCategory = [...byKey.values()].sort((a, b) => b.total - a.total)
  res.json({ month, total: Math.round(total * 100) / 100, byCategory })
})

// ── reads ────────────────────────────────────────────────────────────────────
router.get('/mine', requireAuth, async (_req, res) => {
  const rows = await Expense.find({ orgId: res.locals.orgId, loggedBy: res.locals.uid })
    .sort({ updatedAt: -1 }).limit(200).lean()
  res.json({ expenses: rows.map(serialize) })
})

// Verification queue + history. Optional ?status= & ?logger= filters. Money roles can act on it;
// analyst can only read it (canViewAll) — the frontend hides action buttons for analyst, and every
// mutating route below stays canVerify-only regardless.
router.get('/', requireAuth, async (req, res) => {
  if (!canViewAll(res)) return res.status(403).json({ error: 'forbidden' })
  const q: Record<string, unknown> = { orgId: res.locals.orgId }
  if (typeof req.query.status === 'string' && req.query.status) q.status = req.query.status
  if (typeof req.query.logger === 'string' && req.query.logger) q.loggedBy = req.query.logger
  const rows = await Expense.find(q).sort({ updatedAt: -1 }).limit(500).lean()
  res.json({ expenses: rows.map(serialize) })
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const exp = await Expense.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!exp) return res.status(404).json({ error: 'not_found' })
  if (!canViewAll(res) && exp.loggedBy !== res.locals.uid) return res.status(403).json({ error: 'forbidden' })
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
    const exp = await Expense.create({
      orgId,
      loggedBy: res.locals.uid,
      loggedByName: res.locals.displayName || '',
      ...meta(req.body),
      ...timing(req.body, res),
      status: 'draft',
      lines, total, history: [],
      isTest: isPilot(org),
      createdBy: res.locals.uid,
    })
    res.status(201).json({ ok: true, id: exp._id, expense: serialize(exp.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[expense create]', err)
    res.status(400).json({ error: 'create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(req.body?.lines, cats, res.locals.uid, false)
    // Only the owner, only while editable (draft / needs_info).
    const updated = await Expense.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] } },
      { $set: { lines, total, ...meta(req.body), ...timing(req.body, res) } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_editable' })
    res.json({ ok: true, expense: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[expense patch]', err)
    res.status(400).json({ error: 'update_failed' })
  }
})

// ── submit / resubmit (owner) — log the expense, post the settled cash-out ─────
router.post('/:id/submit', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const exp = await Expense.findOne({
      _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] },
    })
    if (!exp) return res.status(409).json({ error: 'not_submittable' })
    // Re-validate stored lines with the receipt rule enforced; recompute label snapshot + total.
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(exp.get('lines'), cats, res.locals.uid, true)
    const wasNeedsInfo = exp.get('status') === 'needs_info'
    const event = wasNeedsInfo ? 'resubmitted' : 'logged'
    // Money roles (books) are trusted at entry → straight to 'verified' (no verify queue). Everyone
    // else's entry goes to 'logged' for a plant_manager/accountant to verify.
    const trusted = canVerify(res)
    const now = new Date()
    const history: any[] = [{ event, by: res.locals.uid, byName: res.locals.displayName || '', at: now }]
    const set: any = { status: trusted ? 'verified' : 'logged', lines, total, sendBackReason: '' }
    if (trusted) {
      set.decidedBy = res.locals.uid; set.decidedByName = res.locals.displayName || ''; set.decidedAt = now
      history.push({ event: 'verified', by: res.locals.uid, byName: res.locals.displayName || '', at: now })
    }
    const updated = await Expense.findOneAndUpdate(
      { _id: exp._id, status: { $in: ['draft', 'needs_info'] } },
      { $set: set, $push: { history: { $each: history } } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_submittable' })
    // 'due' → open payable (owed, in the projection); 'paid' → already-settled cash-out.
    if (updated.get('paymentTiming') === 'due') {
      await upsertPayableForExpense(res.locals.orgId, {
        _id: updated._id, payee: updated.get('payee'), purpose: updated.get('purpose'), categoryLabel: (updated.get('lines') as any)?.[0]?.categoryLabel, total: updated.get('total'),
        dueDate: updated.get('dueDate'), issuedAt: updated.get('createdAt'),
      })
    } else {
      await upsertSettledCashOutForExpense(res.locals.orgId, {
        _id: updated._id, payee: updated.get('payee'), purpose: updated.get('purpose'), categoryLabel: (updated.get('lines') as any)?.[0]?.categoryLabel, loggedByName: updated.get('loggedByName'),
        total: updated.get('total'), loggedAt: updated.get('createdAt'),
      })
    }
    notifyExpenseEvent(res.locals.orgId, updated.toObject() as any, trusted ? 'verified' : event).catch(() => {})
    res.json({ ok: true, expense: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[expense submit]', err)
    res.status(400).json({ error: 'submit_failed' })
  }
})

// ── attach a receipt (owner or money role) — works AFTER approval/verify ──────
// A vendor invoice often arrives after the work is done and even after the expense is verified, so
// unlike the full edit (draft/needs_info only) this appends a receipt at any LIVE stage. It never
// touches the amount, so the posted ledger entry is unaffected — only the paper trail is completed.
router.post('/:id/receipt', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const photos = pickPhotos(req.body?.photos, res.locals.uid)
  if (!photos.length) return res.status(400).json({ error: 'photo_required' })
  const exp = await Expense.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!exp) return res.status(404).json({ error: 'not_found' })
  // The person holding the invoice is the logger; a money role may also complete the trail.
  if (exp.get('loggedBy') !== res.locals.uid && !canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  // Any live status — a rejected/withdrawn expense is dead and takes no more receipts.
  if (!['draft', 'logged', 'needs_info', 'verified'].includes(exp.get('status'))) return res.status(409).json({ error: 'not_editable' })
  const lines = (exp.get('lines') as any[]) ?? []
  if (!lines.length) return res.status(409).json({ error: 'no_lines' })
  const raw = Number(req.body?.lineIndex)
  const idx = Number.isInteger(raw) && raw >= 0 && raw < lines.length ? raw : 0
  lines[idx].receipts = [...(lines[idx].receipts ?? []), ...photos]
  lines[idx].noReceipt = false
  lines[idx].noReceiptReason = ''
  exp.set('lines', lines)
  exp.get('history').push({ event: 'receipt_added', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() })
  await exp.save()
  res.json({ ok: true, expense: serialize(exp.toObject()) })
})

// ── withdraw (owner) — cancels any posted cash-out ────────────────────────────
router.post('/:id/withdraw', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, loggedBy: res.locals.uid, status: { $in: ['draft', 'logged', 'needs_info'] } },
    { $set: { status: 'withdrawn' }, $push: { history: { event: 'withdrawn', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } } },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_withdrawable' })
  await cancelEntryForSource(res.locals.orgId, 'expense', updated._id)
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── mark paid (money roles) — an owed-later bill was actually paid → settle the payable ───────────
router.post('/:id/mark-paid', requireAuth, async (req, res) => {
  if (!canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, paymentTiming: 'due', paidDate: null, status: { $in: ['logged', 'verified'] } },
    { $set: { paidDate: new Date() } },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_markable' })
  await settleEntryForSource(res, 'expense', updated._id)
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── verify (money roles) ──────────────────────────────────────────────────────
router.post('/:id/verify', requireAuth, async (req, res) => {
  if (!canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const now = new Date()
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'logged' },
    {
      $set: { status: 'verified', decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now, rejectReason: '' },
      $push: { history: { event: 'verified', by: res.locals.uid, byName: res.locals.displayName || '', at: now } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_verifiable' })
  notifyExpenseEvent(res.locals.orgId, updated.toObject() as any, 'verified').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── send back for a fix (plant_manager) ───────────────────────────────────────
router.post('/:id/send-back', requireAuth, async (req, res) => {
  if (!canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'logged' },
    {
      $set: { status: 'needs_info', sendBackReason: reason },
      $push: { history: { event: 'sent_back', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_sendbackable' })
  notifyExpenseEvent(res.locals.orgId, updated.toObject() as any, 'sent_back').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── reject (plant_manager) — cancels the posted cash-out ──────────────────────
router.post('/:id/reject', requireAuth, async (req, res) => {
  if (!canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  // Rejectable from logged / needs_info / verified (a rare reversal); either way, cancel the cash-out.
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['logged', 'needs_info', 'verified'] } },
    {
      $set: { status: 'rejected', rejectReason: reason, decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now },
      $push: { history: { event: 'rejected', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_rejectable' })
  await cancelEntryForSource(res.locals.orgId, 'expense', updated._id)
  notifyExpenseEvent(res.locals.orgId, updated.toObject() as any, 'rejected').catch(() => {})
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// Record an "expected" recurring draft with the (possibly edited) amount + timing → posts the ledger,
// verified at entry (money role). paymentTiming defaults to the draft's; money roles may switch it.
router.post('/:id/record', requireAuth, async (req, res) => {
  if (!canVerify(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const exp = await Expense.findOne({ _id: req.params.id, orgId: res.locals.orgId, source: 'recurring', status: 'draft' })
  if (!exp) return res.status(409).json({ error: 'not_recordable' })
  const amount = Number(req.body?.amount)
  if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'invalid_amount' })
  const amt = Math.round(amount * 100) / 100
  const t = req.body?.paymentTiming ? timing(req.body, res)
    : { paymentTiming: exp.get('paymentTiming') as 'paid' | 'due', dueDate: exp.get('dueDate') as Date | null }
  const now = new Date()
  const updated = await Expense.findOneAndUpdate(
    { _id: exp._id, status: 'draft' },
    {
      $set: {
        status: 'verified', total: amt, 'lines.0.amount': amt,
        paymentTiming: t.paymentTiming, dueDate: t.dueDate,
        decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now,
      },
      $push: { history: { $each: [
        { event: 'logged', by: res.locals.uid, byName: res.locals.displayName || '', at: now },
        { event: 'verified', by: res.locals.uid, byName: res.locals.displayName || '', at: now },
      ] } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_recordable' })
  if (updated.get('paymentTiming') === 'due') {
    await upsertPayableForExpense(res.locals.orgId, {
      _id: updated._id, payee: updated.get('payee'), purpose: updated.get('purpose'), categoryLabel: (updated.get('lines') as any)?.[0]?.categoryLabel, total: updated.get('total'),
      dueDate: updated.get('dueDate'), issuedAt: updated.get('createdAt'),
    })
  } else {
    await upsertSettledCashOutForExpense(res.locals.orgId, {
      _id: updated._id, payee: updated.get('payee'), purpose: updated.get('purpose'), categoryLabel: (updated.get('lines') as any)?.[0]?.categoryLabel, loggedByName: updated.get('loggedByName'),
      total: updated.get('total'), loggedAt: updated.get('createdAt'),
    })
  }
  res.json({ ok: true, expense: serialize(updated.toObject()) })
})

// ── recurring templates (config: plant_manager only to edit; money roles may list) ────────────────
const canConfig = (res: Response) => hasRole(res, 'plant_manager')
function templateBody(body: any) {
  const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 120) : ''
  const categoryKey = typeof body?.categoryKey === 'string' ? body.categoryKey.trim() : ''
  const defaultAmount = Number(body?.defaultAmount)
  const dayOfMonth = Number(body?.dayOfMonth)
  const defaultTiming: 'paid' | 'due' = body?.defaultTiming === 'due' ? 'due' : 'paid'
  if (!label || !categoryKey) throw new Error('missing_fields')
  if (!Number.isFinite(defaultAmount) || defaultAmount < 0) throw new Error('invalid_amount')
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 28) throw new Error('invalid_day')
  return { label, categoryKey, defaultAmount: Math.round(defaultAmount * 100) / 100, dayOfMonth, defaultTiming }
}
router.post('/recurring-templates', requireAuth, async (req, res) => {
  if (!canConfig(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const t = await RecurringExpense.create({ orgId: res.locals.orgId, ...templateBody(req.body), active: true, createdBy: res.locals.uid })
    res.status(201).json({ ok: true, template: serializeTemplate(t.toObject()) })
  } catch (e: any) { res.status(400).json({ error: e.message === 'missing_fields' || e.message?.startsWith('invalid') ? e.message : 'create_failed' }) }
})
router.patch('/recurring-templates/:id', requireAuth, async (req, res) => {
  if (!canConfig(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const set: any = { ...templateBody(req.body) }
    if (typeof req.body?.active === 'boolean') set.active = req.body.active
    const t = await RecurringExpense.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true })
    if (!t) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true, template: serializeTemplate(t.toObject()) })
  } catch (e: any) { res.status(400).json({ error: e.message === 'missing_fields' || e.message?.startsWith('invalid') ? e.message : 'update_failed' }) }
})
router.delete('/recurring-templates/:id', requireAuth, async (req, res) => {
  if (!canConfig(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  await RecurringExpense.deleteOne({ _id: req.params.id, orgId: res.locals.orgId })
  res.json({ ok: true })
})

export default router
