import { Router } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import Payment from '../models/Payment'
import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import {
  ingestAdvice, loadTargets, confirmPayment, unconfirmPayment, dismissPayment, bankCredits, confirmBankCredit,
  seenInBank, tdsSummary, gstinsOfChannel, type ConfirmLine,
} from '../services/payments'
import { paySummary } from '../services/paymentMatch'

// B2B payments (docs/superpowers/specs/2026-10-25-b2b-payments-design.md): advices awaiting confirmation, Firstclub
// bank credits to match, confirmed payments, TDS by quarter. Plant manager and accountant only (D2) — the app's money
// gate — for reading as well as acting.
const router = Router()
const ERR_STATUS: Record<string, number> = { not_found: 404, not_awaiting: 409, duplicate_utr: 409, unknown_credit: 404 }
const actor = (res: any) => ({ uid: res.locals.uid, name: res.locals.displayName || '' })
const oid = (s: unknown) => /^[0-9a-f]{24}$/i.test(String(s ?? ''))

// GET /api/payments?tab=todo|confirmed|dismissed — newest first; never the PDF bytes.
router.get('/', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const tab = String(req.query.tab ?? 'todo')
  const status = tab === 'confirmed' ? ['confirmed'] : tab === 'dismissed' ? ['dismissed'] : ['awaiting', 'parked']
  try {
    const rows = await Payment.find({ orgId: res.locals.orgId, status: { $in: status } } as any).sort({ paidOn: -1, createdAt: -1 }).limit(tab === 'todo' ? 500 : 300).lean() as any[]
    // D12 "seen in bank", only where a person still has to decide.
    if (tab === 'todo') await Promise.all(rows.map(async r => { r.seenInBank = r.status === 'awaiting' ? await seenInBank(res.locals.orgId, r) : null }))
    res.json({ rows })
  } catch (err) {
    console.error('[payments] list failed', err)
    res.status(500).json({ error: 'payments_list_failed' })
  }
})

// GET /api/payments/counts — the nav badge: payments a person still has to look at.
router.get('/counts', requireAuth, async (_req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  res.json({ todo: await Payment.countDocuments({ orgId: res.locals.orgId, status: { $in: ['awaiting', 'parked'] } }) })
})

// GET /api/payments/tds — TDS withheld by client and quarter, for Form 26AS (slice 3).
router.get('/tds', requireAuth, async (_req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  try { res.json({ rows: await tdsSummary(res.locals.orgId) }) }
  catch (err) { console.error('[payments] tds failed', err); res.status(500).json({ error: 'tds_failed' }) }
})

// GET /api/payments/bank-credits — Firstclub credits on committed statements not yet recorded (slice 2).
router.get('/bank-credits', requireAuth, async (_req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  try { res.json({ rows: await bankCredits(res.locals.orgId) }) }
  catch (err) { console.error('[payments] bank credits failed', err); res.status(500).json({ error: 'bank_credits_failed' }) }
})

// GET /api/payments/targets?channel=firstclub — the open invoices of a payer's clients, for picking by hand.
router.get('/targets', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const gstins = await gstinsOfChannel(res.locals.orgId, String(req.query.channel ?? ''))
  try { res.json(await targetsPayload(res.locals.orgId, gstins)) }
  catch (err) { console.error('[payments] targets failed', err); res.status(500).json({ error: 'targets_failed' }) }
})

// POST /api/payments/bank-credits/confirm { credit: {statementId, utr, date, description, amount, channel}, lines }
router.post('/bank-credits/confirm', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const c = req.body?.credit ?? {}
  if (!oid(c.statementId) || !(Number(c.amount) > 0)) return res.status(400).json({ error: 'bad_credit' })
  try {
    const out = await confirmBankCredit(res.locals.orgId, {
      statementId: String(c.statementId), utr: c.utr ? String(c.utr) : null, date: String(c.date ?? ''),
      description: String(c.description ?? ''), amount: Number(c.amount), channel: String(c.channel ?? ''),
    }, parseLines(req.body?.lines), actor(res))
    if (!out.ok) return res.status(ERR_STATUS[out.error] ?? 400).json({ error: out.error })
    res.json(out)
  } catch (err) {
    console.error('[payments] bank confirm failed', err)
    res.status(500).json({ error: 'bank_confirm_failed' })
  }
})

// POST /api/payments/upload { dataBase64 } — an advice that never came by email.
router.post('/upload', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId }).select('slug settings company').lean()
    res.json(await ingestAdvice(org, { base64: dataBase64, source: 'upload', uid: res.locals.uid }))
  } catch (err) {
    console.error('[payments] upload failed', err)
    res.status(500).json({ error: 'advice_upload_failed' })
  }
})

// GET /api/payments/:id — the payment, plus everything the confirm screen needs: its client set's open invoices (with
// what each is expected to pay) and their credit notes (D10).
router.get('/:id', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const p = await Payment.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
    if (!p) return res.status(404).json({ error: 'not_found' })
    const extra = p.status === 'confirmed' || !(p.clientGstins ?? []).length ? { targets: [], creditNotes: [] }
      : await targetsPayload(res.locals.orgId, p.clientGstins, String(p._id))
    res.json({ payment: p, ...extra, seenInBank: await seenInBank(res.locals.orgId, p) })
  } catch (err) {
    console.error('[payments] detail failed', err)
    res.status(500).json({ error: 'payment_detail_failed' })
  }
})

// GET /api/payments/:id/pdf — the advice as received.
router.get('/:id/pdf', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const p = await Payment.findOne({ _id: req.params.id, orgId: res.locals.orgId }).select('+pdf utr paymentNo').lean() as any
  if (!p?.pdf) return res.status(404).json({ error: 'not_found' })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="payment-${String(p.paymentNo ?? p.utr ?? p._id).replace(/[^A-Za-z0-9-]/g, '')}.pdf"`)
  res.send(Buffer.from(p.pdf.buffer ?? p.pdf))
})

// POST /api/payments/:id/confirm { lines: [{ lineId, invoice: {kind, id}, amount?, creditNoteId? }] }
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const out = await confirmPayment(res.locals.orgId, String(req.params.id), parseLines(req.body?.lines), actor(res))
    if (!out.ok) return res.status(ERR_STATUS[out.error] ?? 400).json({ error: out.error })
    res.json(out)
  } catch (err) {
    console.error('[payments] confirm failed', err)
    res.status(500).json({ error: 'payment_confirm_failed' })
  }
})

// POST /api/payments/:id/unconfirm — undo a confirm; the receivables it settled re-open (D16).
router.post('/:id/unconfirm', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    if (!(await unconfirmPayment(res.locals.orgId, String(req.params.id)))) return res.status(409).json({ error: 'not_confirmed' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[payments] unconfirm failed', err)
    res.status(500).json({ error: 'payment_unconfirm_failed' })
  }
})

// POST /api/payments/:id/dismiss { reason } — not ours / a duplicate / unreadable and handled elsewhere.
router.post('/:id/dismiss', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const reason = String(req.body?.reason ?? '').trim().slice(0, 300)
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  if (!(await dismissPayment(res.locals.orgId, String(req.params.id), reason))) return res.status(409).json({ error: 'not_dismissable' })
  res.json({ ok: true })
})

// POST /api/payments/:id/reparse — read a parked advice's stored PDF again.
router.post('/:id/reparse', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!oid(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const p = await Payment.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'parked' }).select('+pdf emailId emailSubject').lean() as any
    if (!p) return res.status(409).json({ error: 'not_parked' })
    if (!p.pdf) return res.status(409).json({ error: 'no_stored_pdf' })
    const org = await Organization.findOne({ slug: res.locals.orgId }).select('slug settings company').lean()
    res.json(await ingestAdvice(org, { base64: Buffer.from(p.pdf.buffer ?? p.pdf).toString('base64'), source: 'upload', emailId: p.emailId, subject: p.emailSubject, uid: res.locals.uid, replaceId: String(p._id) }))
  } catch (err) {
    console.error('[payments] reparse failed', err)
    res.status(500).json({ error: 'advice_reparse_failed' })
  }
})

function parseLines(raw: unknown): ConfirmLine[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 200).map((l: any) => ({
    lineId: l?.lineId ? String(l.lineId) : undefined,
    invoice: l?.invoice && ['challan', 'imported'].includes(l.invoice.kind) && oid(l.invoice.id) ? { kind: l.invoice.kind, id: String(l.invoice.id) } : null,
    amount: l?.amount != null ? Number(l.amount) : undefined,
    creditNoteId: oid(l?.creditNoteId) ? String(l.creditNoteId) : null,
  }))
}

async function targetsPayload(orgId: string, gstins: string[], excludePaymentId?: string) {
  const [targets, cns] = await Promise.all([
    loadTargets(orgId, gstins, { excludePaymentId }),
    AccountEntry.find({ orgId, 'source.kind': 'credit_note', status: { $ne: 'cancelled' }, 'party.gstin': { $in: gstins } })
      .select('source appliesTo amount party.gstin').sort({ createdAt: -1 }).limit(300).lean() as Promise<any[]>,
  ])
  return {
    targets: targets.map(t => ({
      kind: t.kind, id: t.id, ids: t.ids, invoiceNo: t.invoiceNo, clientGstin: t.clientGstin, customer: t.customer, date: t.date,
      invoiceValue: t.invoiceValue, grnValue: t.grnValue, basis: t.basis, ...paySummary(t),
    })),
    creditNotes: cns.map(c => ({ id: String(c.source.id), number: c.source.ref ?? null, amount: Math.abs(Number(c.amount) || 0), appliesTo: c.appliesTo?.invoiceNo ?? null, clientGstin: c.party?.gstin ?? null })),
  }
}

export default router
