import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import CreditNote from '../models/CreditNote'
import { CREDIT_NOTE_ROLES } from '../services/inboundDebitNote'

// Credit notes against client debit notes. Slice 1 is read-only: the intake pipeline
// (services/inboundDebitNote.ts) fills the queue; confirm/number/PDF land in slice 2.
// Access is deliberately wider than hasMoneyAccess (D18): ops_manager runs this workflow.
const router = Router()
const canView = (res: any) => CREDIT_NOTE_ROLES.some(r => hasRole(res, r))
const STATUSES = ['parked', 'awaiting_confirmation', 'confirmed', 'exported', 'rejected']

// GET /api/credit-notes?status=awaiting_confirmation,parked — newest debit note first. Never returns the PDF bytes.
router.get('/', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const wanted = String(req.query.status ?? '').split(',').map(s => s.trim()).filter(s => STATUSES.includes(s)) as any[]
  try {
    const rows = await CreditNote.find({ orgId: res.locals.orgId, ...(wanted.length ? { status: { $in: wanted } } : {}) })
      .sort({ 'debitNote.date': -1, createdAt: -1 }).limit(500).lean()
    res.json({ rows })
  } catch (err) {
    console.error('[credit-notes] list failed', err)
    res.status(500).json({ error: 'credit_notes_list_failed' })
  }
})

// GET /api/credit-notes/counts — drives the nav badge: everything a human still owes an answer.
router.get('/counts', requireAuth, async (_req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [awaiting, parked] = await Promise.all([
      CreditNote.countDocuments({ orgId, status: 'awaiting_confirmation' }),
      CreditNote.countDocuments({ orgId, status: 'parked' }),
    ])
    res.json({ awaiting, parked, toConfirm: awaiting + parked })
  } catch (err) {
    console.error('[credit-notes] counts failed', err)
    res.status(500).json({ error: 'credit_notes_counts_failed' })
  }
})

// GET /api/credit-notes/:id/debit-note.pdf — the original document, for the confirmer to read.
router.get('/:id/debit-note.pdf', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const row = await CreditNote.findOne({ _id: req.params.id, orgId: res.locals.orgId }).select('+debitNote.pdf debitNote.number').lean() as any
    if (!row?.debitNote?.pdf) return res.status(404).json({ error: 'not_found' })
    const buf = Buffer.isBuffer(row.debitNote.pdf) ? row.debitNote.pdf : Buffer.from(row.debitNote.pdf.buffer ?? row.debitNote.pdf)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${String(row.debitNote.number ?? 'debit-note').replace(/[^\w.-]/g, '_')}.pdf"`)
    res.send(buf)
  } catch (err) {
    console.error('[credit-notes] pdf failed', err)
    res.status(404).json({ error: 'not_found' })
  }
})

export default router
