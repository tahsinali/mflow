import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import CreditNote from '../models/CreditNote'
import Challan from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import Organization from '../models/Organization'
import { CREDIT_NOTE_ROLES, ingestDebitNote } from '../services/inboundDebitNote'
import { findCandidates, manualCandidates, rankCandidates, checkLines, poShortage } from '../services/creditNoteMatch'
import { confirmCreditNote } from '../services/creditNoteConfirm'
import { checkInvoice, confirmNonGstCreditNote } from '../services/creditNoteNonGst'
import { renderCreditNotePdf } from '../services/creditNotePdf'
import { buildExportZip, istDayStart, pdfName } from '../services/creditNoteExport'
import { isPlaceholderInvoiceNo, writeBackInvoiceNo } from '../services/invoiceAttribution'

// Credit notes against client debit notes (docs/superpowers/specs/2026-10-06-credit-note-automation-design.md).
// The intake pipeline (services/inboundDebitNote.ts) fills the queue; a human confirms every one (D2).
// Access is deliberately wider than hasMoneyAccess (D18): ops_manager runs this workflow. Dismissing — saying
// "no credit note will be raised" — is plant_manager only (D24).
// What finding a sheet invoice for a debit note needs: the bills it was set off against, and its lines.
const sheetArgs = (dn: any) => ({ billInvoiceNos: (dn.appliedBills ?? []).map((b: any) => String(b.invoiceNo ?? '')), dnLines: dn.lines ?? [] })

const router = Router()
const canView = (res: any) => CREDIT_NOTE_ROLES.some(r => hasRole(res, r))
const STATUSES = ['parked', 'awaiting_confirmation', 'confirmed', 'exported', 'rejected']
const ISSUED: ('confirmed' | 'exported')[] = ['confirmed', 'exported']

// GET /api/credit-notes?status=awaiting_confirmation,parked — newest debit note first. Never returns the PDF bytes.
router.get('/', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const wanted = String(req.query.status ?? '').split(',').map(s => s.trim()).filter(s => STATUSES.includes(s)) as any[]
  try {
    const rows = await CreditNote.find({ orgId: res.locals.orgId, ...(wanted.length ? { status: { $in: wanted } } : {}) })
      .sort({ creditNoteDate: -1, 'debitNote.date': -1, createdAt: -1 }).limit(500).lean()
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
    const [awaiting, parked, neverExported] = await Promise.all([
      CreditNote.countDocuments({ orgId, status: 'awaiting_confirmation' }),
      CreditNote.countDocuments({ orgId, status: 'parked' }),
      // D16: the only completeness check MFlow has (D17) — issued but never sent to the CA.
      CreditNote.countDocuments({ orgId, status: 'confirmed' }),
    ])
    res.json({ awaiting, parked, toConfirm: awaiting + parked, neverExported })
  } catch (err) {
    console.error('[credit-notes] counts failed', err)
    res.status(500).json({ error: 'credit_notes_counts_failed' })
  }
})

// POST /api/credit-notes/export { from, to, ids } — the CA hand-off (D14–D16). `from`/`to` are IST calendar days
// over the CREDIT NOTE date (the GST period it is reported in); `ids` is the per-row include list and must lie
// wholly inside that range, so the zip, the schedule and the range the CA is told about are the same set.
// The FIRST export of a row freezes it (firstExportedAt, status 'exported'); re-export is unlimited.
router.post('/export', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const from = istDayStart(String(req.body?.from ?? '')), toDay = istDayStart(String(req.body?.to ?? ''))
  if (!from || !toDay || toDay < from) return res.status(400).json({ error: 'invalid_range' })
  const to = new Date(toDay.getTime() + 86_400_000)
  const ids = [...new Set<string>((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))].filter(s => /^[0-9a-f]{24}$/i.test(s))
  if (!ids.length || ids.length > 500) return res.status(400).json({ error: 'nothing_selected' })
  try {
    const orgId = res.locals.orgId
    const rows = await CreditNote.find({ orgId, _id: { $in: ids }, status: { $in: ISSUED }, creditNoteDate: { $gte: from, $lt: to } })
      .sort({ creditNoteNo: 1 }).lean() as any[]
    if (rows.length !== ids.length) return res.status(409).json({ error: 'selection_out_of_range' })
    const label = `${req.body.from}_to_${req.body.to}`
    const zip = await buildExportZip(rows, `credit-note-schedule_${label}.csv`, `non-gst-credit-notes_${label}.csv`)
    // Stamp only once the archive exists. First export freezes; every export counts.
    const now = new Date()
    await CreditNote.updateMany({ orgId, _id: { $in: ids }, firstExportedAt: null }, { $set: { firstExportedAt: now, firstExportedBy: res.locals.uid, status: 'exported' } })
    await CreditNote.updateMany({ orgId, _id: { $in: ids } }, { $inc: { exportCount: 1 } })
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', `attachment; filename="credit-notes_${label}.zip"`)
    res.send(zip)
  } catch (err) {
    console.error('[credit-notes] export failed', err)
    res.status(500).json({ error: 'credit_note_export_failed' })
  }
})

// POST /api/credit-notes/upload { dataBase64 } — a debit note that never came by email (or came garbled).
// Same ingest as email; the human bringing it in stands in for the subject check. A parked row with the same
// note number is superseded.
router.post('/upload', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId }).select('slug settings company').lean()
    const out = await ingestDebitNote(org, { base64: dataBase64, source: 'upload', subjectClass: null, quiet: true })
    res.json(out)
  } catch (err) {
    console.error('[credit-notes] upload failed', err)
    res.status(500).json({ error: 'debit_note_upload_failed' })
  }
})

// GET /api/credit-notes/:id — one row plus everything the confirmer judges with: candidate invoices (each with
// per-line rate/units checks), the suggestion and where it came from, and our own shortage on the PO.
router.get('/:id', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const row = await CreditNote.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!row) return res.status(404).json({ error: 'not_found' })
    const dn = row.debitNote ?? {}
    const canMatch = row.status === 'awaiting_confirmation' && row.clientGstin && row.kind !== 'non_gst'
    const candidates = canMatch ? await findCandidates(orgId, row.clientGstin, dn.poNo ?? null, dn.claimedInvoiceNo ?? null, sheetArgs(dn)) : []
    const suggestion = canMatch ? rankCandidates(dn.claimedInvoiceNo ?? null, dn.lines ?? [], candidates) : { challanId: null, suggestedBy: null }
    const shortage = row.clientGstin ? await poShortage(orgId, row.clientGstin, dn.poNo ?? null) : null
    const terms = row.clientGstin ? await ClientTerms.findOne({ orgId, clientGstin: row.clientGstin }).select('address').lean() as any : null
    res.json({
      row, suggestion, shortage,
      partyAddress: terms?.address ?? dn.issuer?.address ?? null,
      candidates: candidates.map(c => ({ ...c, checks: checkLines(dn.lines ?? [], c) })),
    })
  } catch (err) {
    console.error('[credit-notes] detail failed', err)
    res.status(500).json({ error: 'credit_note_detail_failed' })
  }
})

// GET /api/credit-notes/:id/check-invoice?invoiceNo= — a non-GST note: the invoice the confirmer typed, and whether
// its payment is short by about this note's amount (advice only — confirming is not gated on it).
router.get('/:id/check-invoice', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const typed = String(req.query.invoiceNo ?? '').trim()
  if (!typed || typed.length > 32) return res.status(400).json({ error: 'invalid_invoice_no' })
  try {
    const orgId = res.locals.orgId
    const row = await CreditNote.findOne({ _id: req.params.id, orgId }).select('clientGstin kind debitNote.total').lean() as any
    if (!row?.clientGstin || row.kind !== 'non_gst') return res.status(404).json({ error: 'not_found' })
    const invoice = await checkInvoice(orgId, row.clientGstin, typed, Number(row.debitNote?.total) || 0)
    if (!invoice) return res.status(404).json({ error: 'invoice_not_found' })
    res.json({ invoice })
  } catch (err) {
    console.error('[credit-notes] check-invoice failed', err)
    res.status(500).json({ error: 'credit_note_check_invoice_failed' })
  }
})

// GET /api/credit-notes/:id/invoices — "Change invoice": any recent dispatch to this client.
router.get('/:id/invoices', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const row = await CreditNote.findOne({ _id: req.params.id, orgId: res.locals.orgId }).select('clientGstin debitNote.lines').lean() as any
    if (!row?.clientGstin) return res.status(404).json({ error: 'not_found' })
    const cands = await manualCandidates(res.locals.orgId, row.clientGstin, 365, row.debitNote?.lines ?? [])
    res.json({ candidates: cands.map(c => ({ ...c, checks: checkLines(row.debitNote?.lines ?? [], c) })) })
  } catch (err) {
    console.error('[credit-notes] invoices failed', err)
    res.status(500).json({ error: 'credit_note_invoices_failed' })
  }
})

// POST /api/credit-notes/:id/invoice-no { challanId, invoiceNo } — the original invoice is a dispatch on the PO
// whose number never reached MFlow (blank, or the GRNDISP-* marker). The confirmer types it in; it is saved on
// that dispatch (so B2B Billing and later GRNs see it too) and the candidate becomes confirmable. Fill-only:
// only a dispatch this row offers, only over a placeholder, never a number another dispatch already carries.
// A separate step from confirm, so the number is on screen before a CN number is burnt against it.
router.post('/:id/invoice-no', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  const challanId = String(req.body?.challanId ?? '')
  const invoiceNo = String(req.body?.invoiceNo ?? '').trim()
  if (!/^[0-9a-f]{24}$/i.test(challanId)) return res.status(400).json({ error: 'invoice_required' })
  if (!invoiceNo || invoiceNo.length > 32 || isPlaceholderInvoiceNo(invoiceNo) || !/\d/.test(invoiceNo)) return res.status(400).json({ error: 'invalid_invoice_no' })
  try {
    const orgId = res.locals.orgId
    const row = await CreditNote.findOne({ _id: req.params.id, orgId }).select('clientGstin status debitNote.poNo debitNote.claimedInvoiceNo').lean() as any
    if (!row) return res.status(404).json({ error: 'not_found' })
    if (row.status !== 'awaiting_confirmation' || !row.clientGstin) return res.status(409).json({ error: 'not_awaiting' })
    const cands = await findCandidates(orgId, row.clientGstin, row.debitNote?.poNo ?? null, row.debitNote?.claimedInvoiceNo ?? null)
    if (!cands.some(c => c.challanId === challanId)) return res.status(400).json({ error: 'challan_not_candidate' })
    const ch = await Challan.findOne({ _id: challanId, orgId }).select('externalInvoiceNo').lean() as any
    if (!isPlaceholderInvoiceNo(ch?.externalInvoiceNo)) return res.status(409).json({ error: 'invoice_no_already_set' })
    const r = await writeBackInvoiceNo(orgId, challanId, ch?.externalInvoiceNo ?? null, invoiceNo, res.locals.uid, 'credit_note')
    if (r !== 'ok') return res.status(409).json({ error: r === 'duplicate' ? 'duplicate_invoice_no' : 'stale' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[credit-notes] invoice-no failed', err)
    res.status(500).json({ error: 'credit_note_invoice_no_failed' })
  }
})

// POST /api/credit-notes/:id/confirm { challanId | importedInvoiceId, partyAddress? } — number, date and snapshot it
// (D3/D13). importedInvoiceId: the original is an invoice made outside MFlow (the old invoice sheet).
// partyAddress, when sent, is the human's correction of the client's registered address (D19) — saved to
// ClientTerms so the next credit note prints it too.
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  // A non-GST note: { invoiceNo } — the invoice its deduction came off, as typed.
  if (typeof req.body?.invoiceNo === 'string') {
    const typed = req.body.invoiceNo.trim()
    if (!typed || typed.length > 32) return res.status(400).json({ error: 'invalid_invoice_no' })
    try {
      const out = await confirmNonGstCreditNote(res.locals.orgId, String(req.params.id), typed, { uid: res.locals.uid, name: res.locals.displayName || '' })
      if (!out.ok) return res.status(out.error === 'not_found' ? 404 : 409).json({ error: out.error })
      return res.json(out)
    } catch (err) {
      console.error('[credit-notes] non-gst confirm failed', err)
      return res.status(500).json({ error: 'credit_note_confirm_failed' })
    }
  }
  const imported = req.body?.importedInvoiceId != null
  const challanId = String((imported ? req.body?.importedInvoiceId : req.body?.challanId) ?? '')
  if (!/^[0-9a-f]{24}$/i.test(challanId)) return res.status(400).json({ error: 'invoice_required' })
  try {
    const orgId = res.locals.orgId
    const partyAddress = typeof req.body?.partyAddress === 'string' ? req.body.partyAddress.trim().slice(0, 500) : ''
    if (partyAddress) {
      const row = await CreditNote.findOne({ _id: req.params.id, orgId }).select('clientGstin clientName').lean() as any
      if (row?.clientGstin) await ClientTerms.updateOne(
        { orgId, clientGstin: row.clientGstin },
        { $set: { address: partyAddress }, $setOnInsert: { clientName: row.clientName, createdBy: res.locals.uid } },
        { upsert: true },
      ).catch((e: any) => { if (e?.code !== 11000) throw e })   // concurrent first insert — the other writer won
    }
    // Record whether the confirmer took the suggestion or overrode it — the audit of how hard anyone looked.
    const row = await CreditNote.findOne({ _id: req.params.id, orgId }).select('clientGstin status debitNote.poNo debitNote.claimedInvoiceNo debitNote.lines debitNote.appliedBills').lean() as any
    let suggestedBy: 'invoice_no' | 'po_no' | null = null
    if (row?.status === 'awaiting_confirmation' && row.clientGstin) {
      const dn = row.debitNote ?? {}
      const s = rankCandidates(dn.claimedInvoiceNo ?? null, dn.lines ?? [], await findCandidates(orgId, row.clientGstin, dn.poNo ?? null, dn.claimedInvoiceNo ?? null, sheetArgs(dn)))
      if (s.challanId === challanId) suggestedBy = s.suggestedBy
    }
    const out = await confirmCreditNote(orgId, String(req.params.id), { kind: imported ? 'imported' : 'challan', id: challanId }, { uid: res.locals.uid, name: res.locals.displayName || '' }, new Date(), suggestedBy)
    if (!out.ok) return res.status(out.error === 'not_found' ? 404 : 409).json({ error: out.error })
    res.json(out)
  } catch (err) {
    console.error('[credit-notes] confirm failed', err)
    res.status(500).json({ error: 'credit_note_confirm_failed' })
  }
})

// POST /api/credit-notes/:id/dismiss { reason } — no credit note will be raised. plant_manager only (D24).
router.post('/:id/dismiss', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500)
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  try {
    const r = await CreditNote.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['awaiting_confirmation', 'parked'] }, confirmingAt: null },
      { $set: { status: 'rejected', rejectReason: reason, rejectedBy: res.locals.uid, rejectedByName: res.locals.displayName || '', rejectedAt: new Date() } },
    )
    if (!r) return res.status(409).json({ error: 'not_dismissable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[credit-notes] dismiss failed', err)
    res.status(500).json({ error: 'credit_note_dismiss_failed' })
  }
})

// POST /api/credit-notes/:id/reparse — re-read a parked row's stored PDF. Opening it here vouches for the
// subject line; every document-level check (parties, arithmetic) runs again.
router.post('/:id/reparse', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const row = await CreditNote.findOne({ _id: req.params.id, orgId, status: 'parked' }).select('+debitNote.pdf debitNote.source debitNote.emailId debitNote.emailSubject').lean() as any
    if (!row) return res.status(409).json({ error: 'not_parked' })
    const pdf = row.debitNote?.pdf
    if (!pdf) return res.status(409).json({ error: 'no_stored_pdf' })
    const base64 = (Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf.buffer ?? pdf)).toString('base64')
    const org = await Organization.findOne({ slug: orgId }).select('slug settings company').lean()
    const out = await ingestDebitNote(org, {
      base64, source: row.debitNote.source ?? 'inbound_email', emailId: row.debitNote.emailId, subject: row.debitNote.emailSubject,
      subjectClass: null, replaceId: String(row._id), quiet: true,
    })
    res.json(out)
  } catch (err) {
    console.error('[credit-notes] reparse failed', err)
    res.status(500).json({ error: 'debit_note_reparse_failed' })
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

// GET /api/credit-notes/:id/credit-note.pdf — our issued credit note, rendered from its snapshot (D13). A
// download is a preview, not an export: it never freezes anything (D15).
router.get('/:id/credit-note.pdf', requireAuth, async (req, res) => {
  if (!canView(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const row = await CreditNote.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ISSUED } }).lean() as any
    if (!row) return res.status(404).json({ error: 'not_found' })
    const buf = await renderCreditNotePdf(row)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${pdfName(row)}"`)
    res.send(buf)
  } catch (err) {
    console.error('[credit-notes] cn pdf failed', err)
    res.status(500).json({ error: 'credit_note_pdf_failed' })
  }
})

export default router
