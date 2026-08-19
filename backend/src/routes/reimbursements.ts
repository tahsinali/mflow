import { Router, Response } from 'express'
import mongoose from 'mongoose'
import ReimbursementClaim from '../models/ReimbursementClaim'
import Organization from '../models/Organization'
import AccountEntry from '../models/AccountEntry'
import { requireAuth, hasRole } from '../middleware/auth'
import { pickPhotos } from '../services/compliance'
import { upsertPayableForReimbursement, cancelEntryForSource } from '../services/accountEntries'
import { notifyReimbursementEvent } from '../services/reimbursementNotify'

// Staff reimbursement claims. Any authenticated user submits + reads only their OWN claims (self-owed
// ₹ is always visible); plant_manager reads all and approves / sends back / rejects / marks paid. On
// approval a single open payable posts to the AP ledger (party = the employee). One evolving record
// per claim; every transition is appended to `history` and guarded by an atomic status-conditioned
// update. `total` is always recomputed here — never trusted from the body.

const router = Router()
const pm = (res: Response) => hasRole(res, 'plant_manager')
// Who can READ every claim (the full register), not just their own: the plant_manager (who approves),
// the accountant (books role — needs visibility for reconciliation, but NOT approval powers), analyst
// (2026-08-19, Tahsin's call: reimbursements are money OUT — an expense — so the money-blind analyst's
// income/expense split shows it read-only, same as accountant), and hr (needs the register to find
// approved-unpaid claims to pay out — see `canPay`).
const canReadAll = (res: Response) => pm(res) || hasRole(res, 'accountant') || hasRole(res, 'analyst') || hasRole(res, 'hr')
// Who can mark an approved claim paid: plant_manager (full control) plus hr (payout execution only —
// hr cannot approve/reject/send-back, that stays plant_manager-only via `pm`).
const canPay = (res: Response) => pm(res) || hasRole(res, 'hr')
// Reimbursements are oversight-staff only — managers, supervisors, and accounting. Floor workers
// (miller/siever/packer/dispatcher/housekeeping) cannot raise claims; analyst can READ (canReadAll
// above) but never claims one — deliberately excluded from CLAIM_ROLES. Approval stays
// plant_manager-only (`pm`).
const CLAIM_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor', 'accountant']
const canClaim = (res: Response) => CLAIM_ROLES.some(r => hasRole(res, r))
const isPilot = (org: any) => org?.settings?.mode === 'pilot'

// Starter classification set used when an org hasn't configured its own categories yet (avoids a
// migration for existing orgs — the form works immediately; the first admin save overrides this).
export const DEFAULT_EXPENSE_CATEGORIES = [
  { key: 'travel', label: 'Travel', active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
  { key: 'fuel', label: 'Fuel', active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
  { key: 'supplies', label: 'Supplies', active: true, usableFor: ['reimbursement'], costType: 'overhead' },
  { key: 'food', label: 'Food', active: true, usableFor: ['reimbursement'], costType: 'overhead' },
  { key: 'maintenance', label: 'Maintenance & Repair', active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'lab_tests', label: 'Lab Tests', active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'misc', label: 'Misc', active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
]

// A category is usable in a given picker if it opts in via usableFor, or is legacy (no usableFor set).
export const usableForKind = (c: any, kind: 'expense' | 'reimbursement'): boolean =>
  !Array.isArray(c?.usableFor) || c.usableFor.length === 0 || c.usableFor.includes(kind)

// ── line building ────────────────────────────────────────────────────────────
// Validate structure, snapshot the category label from the org's live config, normalise receipts, and
// (on submit) enforce the per-line receipt-or-escape-hatch rule. Throws a plain Error whose message is
// an opaque client code. Categories are matched by key against the org's config (any key, even an
// inactive one, is accepted on edit so a mid-flight deactivation never strands an existing draft).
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
  return list.filter(c => usableForKind(c, 'reimbursement'))
}

function serialize(c: any) {
  return {
    _id: c._id, status: c.status, submittedBy: c.submittedBy, submittedByName: c.submittedByName,
    total: c.total, lines: c.lines, history: c.history,
    sendBackReason: c.sendBackReason, rejectReason: c.rejectReason,
    decidedByName: c.decidedByName, decidedAt: c.decidedAt,
    payoutMethod: c.payoutMethod, paidAt: c.paidAt,
    createdAt: c.createdAt, updatedAt: c.updatedAt,
  }
}

// ── categories (for the claim form) ──────────────────────────────────────────
router.get('/categories', requireAuth, async (_req, res) => {
  if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
  const cats = await orgCategories(res.locals.orgId)
  res.json({ categories: cats.filter(c => c.active !== false).map(c => ({ key: c.key, label: c.label })) })
})

// ── reads ────────────────────────────────────────────────────────────────────
router.get('/mine', requireAuth, async (_req, res) => {
  if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
  const claims = await ReimbursementClaim.find({ orgId: res.locals.orgId, submittedBy: res.locals.uid })
    .sort({ updatedAt: -1 }).limit(200).lean()
  res.json({ claims: claims.map(serialize) })
})

// Full register — approval queue + history. plant_manager (approves) + accountant (read-only, books).
// Optional ?status= & ?submitter= filters.
router.get('/', requireAuth, async (req, res) => {
  if (!canReadAll(res)) return res.status(403).json({ error: 'forbidden' })
  const q: Record<string, unknown> = { orgId: res.locals.orgId }
  if (typeof req.query.status === 'string' && req.query.status) q.status = req.query.status
  if (typeof req.query.submitter === 'string' && req.query.submitter) q.submittedBy = req.query.submitter
  const claims = await ReimbursementClaim.find(q).sort({ updatedAt: -1 }).limit(500).lean()
  res.json({ claims: claims.map(serialize) })
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const claim = await ReimbursementClaim.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!claim) return res.status(404).json({ error: 'not_found' })
  if (!canReadAll(res) && claim.submittedBy !== res.locals.uid) return res.status(403).json({ error: 'forbidden' })
  res.json({ claim: serialize(claim) })
})

// ── create / edit (owner) ────────────────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  try {
    if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const configured = (org?.settings?.expenseCategories ?? []) as any[]
    const cats = configured.length ? configured : DEFAULT_EXPENSE_CATEGORIES
    const { lines, total } = buildLines(req.body?.lines, cats, res.locals.uid, false)
    const claim = await ReimbursementClaim.create({
      orgId,
      submittedBy: res.locals.uid,
      submittedByName: res.locals.displayName || '',
      status: 'draft',
      lines, total, history: [],
      isTest: isPilot(org),
      createdBy: res.locals.uid,
    })
    res.status(201).json({ ok: true, id: claim._id, claim: serialize(claim.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[reimbursement create]', err)
    res.status(400).json({ error: 'create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(req.body?.lines, cats, res.locals.uid, false)
    // Only the owner, only while editable (draft / needs_info).
    const updated = await ReimbursementClaim.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, submittedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] } },
      { $set: { lines, total } },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_editable' })
    res.json({ ok: true, claim: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[reimbursement patch]', err)
    res.status(400).json({ error: 'update_failed' })
  }
})

// ── submit / resubmit (owner) ────────────────────────────────────────────────
router.post('/:id/submit', requireAuth, async (req, res) => {
  try {
    if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
    const claim = await ReimbursementClaim.findOne({
      _id: req.params.id, orgId: res.locals.orgId, submittedBy: res.locals.uid, status: { $in: ['draft', 'needs_info'] },
    })
    if (!claim) return res.status(409).json({ error: 'not_submittable' })
    // Re-validate the stored lines with the receipt rule enforced; recompute the label snapshot + total.
    const cats = await orgCategories(res.locals.orgId)
    const { lines, total } = buildLines(claim.get('lines'), cats, res.locals.uid, true)
    const wasNeedsInfo = claim.get('status') === 'needs_info'
    const event = wasNeedsInfo ? 'resubmitted' : 'submitted'
    const updated = await ReimbursementClaim.findOneAndUpdate(
      { _id: claim._id, status: { $in: ['draft', 'needs_info'] } },
      {
        $set: { status: 'submitted', lines, total, sendBackReason: '' },
        $push: { history: { event, by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } },
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'not_submittable' })
    notifyReimbursementEvent(res.locals.orgId, updated.toObject() as any, event).catch(() => {})
    res.json({ ok: true, claim: serialize(updated.toObject()) })
  } catch (err) {
    if (err instanceof LineError) return res.status(400).json({ error: err.message })
    console.error('[reimbursement submit]', err)
    res.status(400).json({ error: 'submit_failed' })
  }
})

// ── withdraw (owner) ─────────────────────────────────────────────────────────
router.post('/:id/withdraw', requireAuth, async (req, res) => {
  if (!canClaim(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const updated = await ReimbursementClaim.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, submittedBy: res.locals.uid, status: { $in: ['draft', 'submitted', 'needs_info'] } },
    { $set: { status: 'withdrawn' }, $push: { history: { event: 'withdrawn', by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() } } },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_withdrawable' })
  res.json({ ok: true, claim: serialize(updated.toObject()) })
})

// ── approve (plant_manager) ──────────────────────────────────────────────────
router.post('/:id/approve', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const now = new Date()
  const updated = await ReimbursementClaim.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'submitted' },
    {
      $set: { status: 'approved', decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now, rejectReason: '' },
      $push: { history: { event: 'approved', by: res.locals.uid, byName: res.locals.displayName || '', at: now } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_approvable' })
  await upsertPayableForReimbursement(res.locals.orgId, updated.toObject() as any)
  notifyReimbursementEvent(res.locals.orgId, updated.toObject() as any, 'approved').catch(() => {})
  res.json({ ok: true, claim: serialize(updated.toObject()) })
})

// ── send back for rework (plant_manager) ─────────────────────────────────────
router.post('/:id/send-back', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  const updated = await ReimbursementClaim.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'submitted' },
    {
      $set: { status: 'needs_info', sendBackReason: reason },
      $push: { history: { event: 'sent_back', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_sendbackable' })
  notifyReimbursementEvent(res.locals.orgId, updated.toObject() as any, 'sent_back').catch(() => {})
  res.json({ ok: true, claim: serialize(updated.toObject()) })
})

// ── reject (plant_manager) ───────────────────────────────────────────────────
router.post('/:id/reject', requireAuth, async (req, res) => {
  if (!pm(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  const now = new Date()
  // Rejectable from submitted OR approved (a rare reversal); if it was approved, cancel the payable.
  const updated = await ReimbursementClaim.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['submitted', 'approved'] } },
    {
      $set: { status: 'rejected', rejectReason: reason, decidedBy: res.locals.uid, decidedByName: res.locals.displayName || '', decidedAt: now },
      $push: { history: { event: 'rejected', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: reason } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_rejectable' })
  await cancelEntryForSource(res.locals.orgId, 'reimbursement', updated._id)
  notifyReimbursementEvent(res.locals.orgId, updated.toObject() as any, 'rejected').catch(() => {})
  res.json({ ok: true, claim: serialize(updated.toObject()) })
})

// ── mark paid (plant_manager, hr) ────────────────────────────────────────────
router.post('/:id/mark-paid', requireAuth, async (req, res) => {
  if (!canPay(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const method = String(req.body?.payoutMethod ?? '')
  if (!['cash', 'bank', 'payroll'].includes(method)) return res.status(400).json({ error: 'invalid_method' })
  const now = new Date()
  const updated = await ReimbursementClaim.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'approved' },
    {
      $set: { status: 'paid', payoutMethod: method, paidAt: now },
      $push: { history: { event: 'paid', by: res.locals.uid, byName: res.locals.displayName || '', at: now, note: method } },
    },
    { new: true },
  )
  if (!updated) return res.status(409).json({ error: 'not_payable' })
  // Settle the matching payable in the same action.
  await AccountEntry.findOneAndUpdate(
    { orgId: res.locals.orgId, 'source.kind': 'reimbursement', 'source.id': updated._id, status: { $in: ['open', 'committed'] } },
    { $set: { status: 'settled', settledAt: now, settledBy: res.locals.displayName || res.locals.uid, note: `Paid via ${method}` } },
  )
  notifyReimbursementEvent(res.locals.orgId, updated.toObject() as any, 'paid').catch(() => {})
  res.json({ ok: true, claim: serialize(updated.toObject()) })
})

export default router
