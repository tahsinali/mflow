import mongoose from 'mongoose'
import Payment from '../models/Payment'
import ClientTerms from '../models/ClientTerms'
import AccountEntry from '../models/AccountEntry'
import Invoice from '../models/Invoice'
import ImportedInvoice from '../models/ImportedInvoice'
import BankStatement from '../models/BankStatement'
import { buildBillingRegister, type RegisterRow } from './billingRegister'
import { looseInvoiceKey } from './grnParse'
import { pdfHash } from './poDedup'
import { IMPORT_CUTOFF, parseSheetDate } from './invoiceSheetImport'
import { parsePaymentAdvicePdf, adviceParkReason, normUtr, deductedOf, type ParsedAdvice } from './paymentAdviceParse'
import {
  paySummary, isSettled, matchAdviceLine, matchBankCredit, tdsOn, basisValue, utrFromText, payTolerance,
  type PayTarget, type PaySummary, type PaymentBasis,
} from './paymentMatch'

// The DB side of B2B payments (docs/superpowers/specs/2026-10-25-b2b-payments-design.md). Pure arithmetic lives in
// paymentMatch.ts; this file loads the invoices a payment can land on, files advices for confirmation, confirms them
// (plant manager / accountant only — enforced by the route), and keeps receivables in step (D16).

const r2 = (n: number) => Math.round(n * 100) / 100
export const PAYMENT_UID = 'payment'            // settledBy on a receivable a confirmed payment settled
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

// ---- clients -------------------------------------------------------------------------------------------

// Who pays through which door (D9, D11): an advice names a payer, never which of its entities; a bank credit names a
// narration. Each maps to a channel, and the channel to every GSTIN tagged with it on Settings > Clients.
export const PAYERS = {
  zoho: { channel: 'noice', label: 'Noice (Moksh)', sender: 'message-service@sender.zoho-books.in' },
  eternal: { channel: 'blinkit', label: 'Eternal (Hyperpure, Blinkit)', sender: 'sap@zomato.com' },
} as const
export const BANK_PAYERS = [{ channel: 'firstclub', label: 'Firstclub', narration: /FIRST\s*CLUB/i }] as const

export async function gstinsOfChannel(orgId: string, channel: string): Promise<string[]> {
  return (await ClientTerms.distinct('clientGstin', { orgId, channel } as any)) as string[]
}

async function basisBy(orgId: string): Promise<Map<string, PaymentBasis>> {
  const ts = await ClientTerms.find({ orgId }).select('clientGstin channel paymentBasis').lean() as any[]
  return new Map(ts.map(t => [String(t.clientGstin), (t.paymentBasis ?? (t.channel === 'noice' ? 'invoice' : 'grn')) as PaymentBasis]))
}

// ---- invoices a payment can land on --------------------------------------------------------------------

// A register row with an invoice behind it, as a payment target. The bill is the sheet/PDF invoice when the row has
// one (the register already prices the row by it), else the MFlow dispatch.
export interface RowTarget extends PayTarget { rowId: string; ids: string[]; customer: string }

// Every payment-relevant figure for a set of register rows: paid so far (confirmed lines, optionally leaving one
// payment out), credit notes landed on each, the TDS ratio, the client's basis.
export async function targetsForRows(orgId: string, rows: RegisterRow[], opts: { excludePaymentId?: string } = {}): Promise<RowTarget[]> {
  const billRows = rows.filter(r => r.challanIds.length || r.importedInvoiceIds.length)
  if (!billRows.length) return []
  const allIds = [...new Set(billRows.flatMap(r => [...r.challanIds, ...r.importedInvoiceIds]))]
  const oids = allIds.map(id => new mongoose.Types.ObjectId(id))
  const [basis, invs, pays, cns] = await Promise.all([
    basisBy(orgId),
    Invoice.find({ orgId, challanId: { $in: oids } }).select('challanId taxableTotal invoiceTotal').lean() as Promise<any[]>,
    Payment.find({ orgId, status: 'confirmed', 'lines.invoice.id': { $in: oids }, ...(opts.excludePaymentId ? { _id: { $ne: opts.excludePaymentId } } : {}) })
      .select('source lines.invoice lines.amount lines.creditNoteId lines.rawBillAmount').lean() as Promise<any[]>,
    AccountEntry.find({ orgId, 'source.kind': 'credit_note', status: { $ne: 'cancelled' }, 'party.gstin': { $in: [...new Set(billRows.map(r => r.clientGstin))] } })
      .select('source.id appliesTo appliesSplit amount party.gstin').lean() as Promise<any[]>,
  ])
  const ratioByChallan = new Map(invs.filter(i => Number(i.invoiceTotal) > 0).map(i => [String(i.challanId), Number(i.taxableTotal) / Number(i.invoiceTotal)]))
  // The old sheet and a later advice / bank credit describe the SAME money — the sheet just has no UTR to dedupe on
  // (Noice and Hyperpure rows never carried one). Per invoice, paid is the larger of the two records, never the sum.
  const paidById = new Map<string, number>()
  const sheetPaidById = new Map<string, number>()
  const repointed = new Map<string, string>()   // credit note id → the invoice id a confirmed line pointed it at (D10)
  // Eternal prints the value its GRN accepted ("Total Amount"). Where MFlow holds no GRN for the invoice (Hyperpure's
  // September GRNs never reached it), that confirmed figure stands in, so a GRN shortfall isn't read as unexplained.
  const adviceGrnById = new Map<string, number>()
  for (const p of pays) for (const l of p.lines ?? []) {
    const id = l.invoice?.id ? String(l.invoice.id) : null
    if (!id) continue
    const into = p.source === 'sheet' ? sheetPaidById : paidById
    into.set(id, (into.get(id) ?? 0) + (Number(l.amount) || 0))
    if (l.creditNoteId) repointed.set(String(l.creditNoteId), id)
    if (p.source === 'eternal_advice' && Number(l.rawBillAmount) > 0) adviceGrnById.set(id, Math.max(adviceGrnById.get(id) ?? 0, Number(l.rawBillAmount)))
  }
  const rowOfId = new Map<string, RegisterRow>()
  for (const r of billRows) for (const id of [...r.challanIds, ...r.importedInvoiceIds]) rowOfId.set(id, r)
  const cnByRow = new Map<string, number>()
  const rowOfBill = (gstin: string | undefined, to: { invoiceNo?: string | null; challanId?: unknown } | undefined) => {
    const chId = to?.challanId ? String(to.challanId) : null
    return (chId && rowOfId.get(chId)) || (to?.invoiceNo
      ? billRows.find(r => r.clientGstin === gstin && [r.invoiceNo, ...r.importedInvoices.map(i => i.invoiceNo)].some(n => n && looseInvoiceKey(n) === looseInvoiceKey(to.invoiceNo!)))
      : undefined)
  }
  const add = (row: RegisterRow | undefined, amt: number) => { if (row) cnByRow.set(row.rowId, (cnByRow.get(row.rowId) ?? 0) + amt) }
  for (const c of cns) {
    const amt = Math.abs(Number(c.amount) || 0)
    const moved = repointed.get(String(c.source?.id))
    if (moved) add(rowOfId.get(moved), amt)
    else if (c.appliesSplit?.length) for (const s of c.appliesSplit) add(rowOfBill(c.party?.gstin, s), Math.abs(Number(s.amount) || 0))
    else add(rowOfBill(c.party?.gstin, c.appliesTo), amt)
  }
  return billRows.map(r => {
    const imported = r.importedInvoices[0]
    const ids = [...r.challanIds, ...r.importedInvoiceIds]
    const ratio = r.challanIds.map(id => ratioByChallan.get(id)).find((x): x is number => x != null) ?? 1 / 1.05
    return {
      rowId: r.rowId, ids, customer: r.customer,
      kind: imported ? 'imported' : 'challan', id: imported ? imported.id : r.challanIds[0],
      invoiceNo: imported?.invoiceNo ?? r.invoiceNo, clientGstin: r.clientGstin, date: r.date,
      invoiceValue: r.invoiceValue ?? 0, taxRatio: ratio,
      grnValue: r.grnValue ?? (ids.map(id => adviceGrnById.get(id)).find((v): v is number => v != null) ?? null),
      basis: basis.get(r.clientGstin) ?? 'grn',
      creditNotes: r2(cnByRow.get(r.rowId) ?? 0),
      paid: r2(Math.max(ids.reduce((s, id) => s + (paidById.get(id) ?? 0), 0), ids.reduce((s, id) => s + (sheetPaidById.get(id) ?? 0), 0))),
    } as RowTarget
  })
}

// The open-for-payment invoices of some clients: every billed register row from the import cutoff to today.
export async function loadTargets(orgId: string, gstins: string[], opts: { excludePaymentId?: string } = {}): Promise<RowTarget[]> {
  if (!gstins.length) return []
  const from = new Date(`${IMPORT_CUTOFF}T00:00:00+05:30`)
  const to = new Date(Date.now() + 2 * 24 * 3600 * 1000)
  const { rows } = await buildBillingRegister(orgId, from, to)
  const want = new Set(gstins)
  return targetsForRows(orgId, rows.filter(r => want.has(r.clientGstin)), opts)
}

// ---- payment status on B2B Billing rows (D7) -----------------------------------------------------------

export interface RowPayment extends PaySummary {
  basis: PaymentBasis
  paidOn: string | null
  payments: { id: string; utr: string | null; paidOn: string | null; amount: number; source: string }[]
  dueDate: string | null
}

export async function attachPayments(orgId: string, rows: RegisterRow[]): Promise<void> {
  const targets = await targetsForRows(orgId, rows)
  if (!targets.length) return
  const oids = [...new Set(targets.flatMap(t => t.ids))].map(id => new mongoose.Types.ObjectId(id))
  const [pays, ars] = await Promise.all([
    Payment.find({ orgId, status: 'confirmed', 'lines.invoice.id': { $in: oids } }).select('utr paidOn source lines.invoice lines.amount').lean() as Promise<any[]>,
    AccountEntry.find({ orgId, type: 'receivable', 'source.kind': { $in: ['challan', 'imported_invoice'] }, 'source.id': { $in: oids } }).select('source.id dueDate').lean() as Promise<any[]>,
  ])
  const dueById = new Map(ars.filter(a => a.dueDate).map(a => [String(a.source.id), new Date(a.dueDate).toISOString().slice(0, 10)]))
  const today = istToday()
  const byRow = new Map(targets.map(t => [t.rowId, t]))
  for (const r of rows as (RegisterRow & { payment?: RowPayment | null })[]) {
    const t = byRow.get(r.rowId)
    if (!t) { r.payment = null; continue }
    const idSet = new Set(t.ids)
    const mine = pays.map(p => ({ p, amount: r2((p.lines ?? []).filter((l: any) => l.invoice?.id && idSet.has(String(l.invoice.id))).reduce((s: number, l: any) => s + (Number(l.amount) || 0), 0)) }))
      .filter(x => x.amount !== 0)
      .sort((a, b) => String(a.p.paidOn ?? '').localeCompare(String(b.p.paidOn ?? '')))
    const dueDate = t.ids.map(id => dueById.get(id)).find(Boolean) ?? null
    const s = paySummary(t, !!dueDate && dueDate < today)
    r.payment = {
      ...s, basis: t.basis, dueDate,
      paidOn: mine.length ? mine[mine.length - 1].p.paidOn ?? null : null,
      payments: mine.map(x => ({ id: String(x.p._id), utr: x.p.utr ?? null, paidOn: x.p.paidOn ?? null, amount: x.amount, source: x.p.source })),
    }
  }
}

// ---- receivables follow confirmed payments (D16) -------------------------------------------------------

// Settle an invoice's receivable once its payment is fully explained (paid, or paid with an unexplained deduction the
// person accepted by confirming); re-open one WE settled when a confirm is undone. A receivable a person settled by
// hand, or the sheet import settled, is never touched.
export async function syncReceivables(orgId: string, targets: RowTarget[]): Promise<void> {
  for (const t of targets) {
    const s = paySummary(t)
    const oids = t.ids.map(id => new mongoose.Types.ObjectId(id))
    const q: any = { orgId, type: 'receivable', 'source.kind': { $in: ['challan', 'imported_invoice'] }, 'source.id': { $in: oids } }
    if (isSettled(s.status)) {
      await AccountEntry.updateMany({ ...q, status: 'open' }, { $set: {
        status: 'settled', settledAt: new Date(), settledBy: PAYMENT_UID,
        note: `Paid ₹${s.paid.toLocaleString('en-IN')} against ₹${s.expected.toLocaleString('en-IN')} expected`
          + (s.status === 'short' ? ` — ₹${s.remaining.toLocaleString('en-IN')} deducted with no explanation on file.` : '.'),
      } })
    } else {
      await AccountEntry.updateMany({ ...q, status: 'settled', settledBy: PAYMENT_UID }, { $set: { status: 'open', settledAt: null, settledBy: null } })
    }
  }
}

// ---- intake: one advice PDF → a payment awaiting confirmation ------------------------------------------

export interface AdviceOutcome { status: 'awaiting' | 'parked' | 'skipped'; reason: string; id?: string; utr?: string }
export interface IngestAdviceInput { base64: string; source: 'inbound_email' | 'upload'; emailId?: string | null; subject?: string | null; uid?: string | null; replaceId?: string | null }

export async function ingestAdvice(
  org: any, input: IngestAdviceInput, parse: (b64: string) => Promise<ParsedAdvice> = parsePaymentAdvicePdf,
): Promise<AdviceOutcome> {
  const orgId: string = org.slug
  const isTest = org.settings?.mode === 'pilot'
  const notOwn = input.replaceId ? { _id: { $ne: input.replaceId } } : {}
  const fileHash = pdfHash(input.base64)
  const dupFile = await Payment.findOne({ orgId, fileHash, status: { $ne: 'parked' }, ...notOwn }).select('_id').lean() as any
  if (dupFile) return { status: 'skipped', reason: 'duplicate_file', id: String(dupFile._id) }

  const parsed = await parse(input.base64)
  const utr = parsed.utrs.length ? parsed.utrs.map(u => u.utr).sort().join('+') : null
  // D15/D17: the same UTR already recorded — from another copy of this advice, a bank credit, or the old sheet.
  if (utr) {
    const same = await Payment.findOne({ orgId, utr, ...notOwn }).select('_id status').lean() as any
    if (same && same.status !== 'parked') return { status: 'skipped', reason: 'duplicate_utr', id: String(same._id), utr }
  }
  const tpl = parsed.template
  let reason = adviceParkReason(parsed, { legalName: org.company?.legalName ?? null, gstin: org.company?.gstin ?? null })
  const payer = tpl ? PAYERS[tpl] : null
  const gstins = payer ? await gstinsOfChannel(orgId, payer.channel) : []
  if (!reason && !gstins.length) reason = 'no_clients_for_payer'
  // Zoho prints the payer's GSTIN — it must be one of the clients on that channel (a vendor's own Zoho can't file here).
  if (!reason && tpl === 'zoho' && parsed.payerGstin && !gstins.includes(parsed.payerGstin)) reason = 'unknown_payer'

  const targets = !reason ? await loadTargets(orgId, gstins) : []
  const lines = parsed.lines.map(l => {
    const m = !reason && tpl ? matchAdviceLine(l, targets, tpl) : { target: null, suggestedBy: null }
    return {
      rawInvoiceNo: l.invoiceRef, rawInvoiceDate: l.invoiceDate, rawBillAmount: l.billAmount, rawBase: l.base, rawGst: l.gst, rawTds: l.tds,
      amount: l.paid,
      invoice: m.target ? { kind: m.target.kind, id: m.target.id, invoiceNo: m.target.invoiceNo, clientGstin: m.target.clientGstin } : { kind: null, id: null, invoiceNo: null, clientGstin: null },
      suggestedBy: m.suggestedBy,
    }
  })
  const doc = {
    orgId, isTest, source: tpl === 'eternal' ? 'eternal_advice' : 'zoho_advice',
    status: reason ? 'parked' : 'awaiting', parkReason: reason,
    payerName: parsed.payerName ?? payer?.label ?? null, clientGstins: gstins, channel: payer?.channel ?? null,
    utr, paymentNo: parsed.paymentNo, paidOn: parsed.paidOn, amount: parsed.amount ?? r2(parsed.lines.reduce((s, l) => s + l.paid, 0) - deductedOf(parsed)),
    fileHash, pdf: Buffer.from(input.base64, 'base64'), emailId: input.emailId ?? null, emailSubject: input.subject ?? null,
    lines, deductions: parsed.deductions, deductionTotal: parsed.deductions.length || parsed.deductionTotal != null ? deductedOf(parsed) : null,
    createdBy: input.uid ?? null,
  }
  try {
    // A parked row for the same email / UTR / the row being re-read is superseded, never duplicated. Parked only.
    const stale: any[] = [{ fileHash }]
    if (input.emailId) stale.push({ emailId: input.emailId, fileHash: null })   // the email-level park (no PDF read), not a sibling PDF's
    if (utr) stale.push({ utr })
    if (input.replaceId) stale.push({ _id: input.replaceId })
    await Payment.deleteMany({ orgId, status: 'parked', $or: stale })
    const created = await Payment.create(doc as any)
    return { status: reason ? 'parked' : 'awaiting', reason: reason ?? 'queued', id: String(created._id), utr: utr ?? undefined }
  } catch (e: any) {
    if (e?.code === 11000) return { status: 'skipped', reason: 'duplicate_utr', utr: utr ?? undefined }
    throw e
  }
}

// Park an email we could not read at all (no PDF / an error), so it is visible on the Payments screen.
export async function parkEmail(org: any, evt: { emailId: string; subject?: string | null }, reason: string): Promise<void> {
  if (evt.emailId && await Payment.exists({ orgId: org.slug, emailId: evt.emailId })) return
  await Payment.create({ orgId: org.slug, isTest: org.settings?.mode === 'pilot', source: 'zoho_advice', status: 'parked', parkReason: reason, amount: 0, emailId: evt.emailId || null, emailSubject: evt.subject ?? null })
}

// ---- confirm / undo / dismiss --------------------------------------------------------------------------

export interface ConfirmLine { lineId?: string; invoice: { kind: 'challan' | 'imported'; id: string } | null; amount?: number; creditNoteId?: string | null }
export type ConfirmError = 'not_found' | 'not_awaiting' | 'unmatched_line' | 'unknown_invoice' | 'amount_mismatch' | 'bad_lines' | 'unknown_credit_note'

// Accept (or correct) which invoice each line pays, then mark the payment confirmed. Advice lines keep the amounts the
// client printed; only a bank / manual payment may be re-split (D11), and its parts must add up to the credit.
export async function confirmPayment(orgId: string, id: string, input: ConfirmLine[], actor: { uid: string; name: string }): Promise<{ ok: true } | { ok: false; error: ConfirmError }> {
  const p = await Payment.findOne({ orgId, _id: id }).lean() as any
  if (!p) return { ok: false, error: 'not_found' }
  if (p.status !== 'awaiting') return { ok: false, error: 'not_awaiting' }
  const resplit = p.source === 'bank' || p.source === 'manual'
  if (!Array.isArray(input) || !input.length || input.length > 200) return { ok: false, error: 'bad_lines' }
  const targets = await loadTargets(orgId, p.clientGstins ?? [], { excludePaymentId: id })
  const byId = new Map<string, RowTarget>()
  for (const t of targets) for (const x of t.ids) byId.set(x, t)

  let lines: any[]
  if (resplit) {
    lines = input.map(l => ({ amount: r2(Number(l.amount)), invoice: l.invoice, creditNoteId: l.creditNoteId ?? null }))
    if (lines.some(l => !Number.isFinite(l.amount) || l.amount <= 0)) return { ok: false, error: 'bad_lines' }
    if (Math.abs(r2(lines.reduce((s, l) => s + l.amount, 0)) - p.amount) > 1) return { ok: false, error: 'amount_mismatch' }
  } else {
    const want = new Map(input.map(l => [String(l.lineId), l]))
    if (want.size !== (p.lines ?? []).length) return { ok: false, error: 'bad_lines' }
    lines = (p.lines ?? []).map((l: any) => {
      const w = want.get(String(l._id))
      return { ...l, invoice: w?.invoice ?? null, creditNoteId: w?.creditNoteId ?? null, _keepSuggestion: true }
    })
  }
  for (const l of lines) {
    if (!l.invoice?.id) return { ok: false, error: 'unmatched_line' }
    const t = byId.get(String(l.invoice.id))
    if (!t) return { ok: false, error: 'unknown_invoice' }
    l._target = t
  }
  const cnIds = lines.map(l => l.creditNoteId).filter(Boolean)
  if (cnIds.length && (await AccountEntry.countDocuments({ orgId, 'source.kind': 'credit_note', 'source.id': { $in: cnIds }, 'party.gstin': { $in: p.clientGstins ?? [] } })) !== new Set(cnIds.map(String)).size) {
    return { ok: false, error: 'unknown_credit_note' }
  }
  const finalLines = lines.map(l => {
    const t: RowTarget = l._target
    const original = (p.lines ?? []).find((x: any) => String(x._id) === String(l._id))
    const changed = original && String(original.invoice?.id ?? '') !== String(t.id)
    return {
      ...(l._id ? { _id: l._id } : {}),
      rawInvoiceNo: l.rawInvoiceNo ?? null, rawInvoiceDate: l.rawInvoiceDate ?? null, rawBillAmount: l.rawBillAmount ?? null,
      rawBase: l.rawBase ?? null, rawGst: l.rawGst ?? null, rawTds: l.rawTds ?? null,
      amount: l.amount,
      tds: l.rawTds ?? tdsOn(basisValue(t), t.taxRatio),
      invoice: { kind: t.kind, id: new mongoose.Types.ObjectId(t.id), invoiceNo: t.invoiceNo, clientGstin: t.clientGstin },
      suggestedBy: resplit ? (l.suggestedBy ?? 'manual') : changed ? 'manual' : (original?.suggestedBy ?? 'manual'),
      creditNoteId: l.creditNoteId ? new mongoose.Types.ObjectId(String(l.creditNoteId)) : null,
    }
  })
  const done = await Payment.findOneAndUpdate({ orgId, _id: id, status: 'awaiting' }, { $set: {
    lines: finalLines, status: 'confirmed', confirmedBy: actor.uid, confirmedByName: actor.name, confirmedAt: new Date(),
  } })
  if (!done) return { ok: false, error: 'not_awaiting' }
  const touched = [...new Map(lines.map(l => [l._target.rowId, l._target as RowTarget])).values()]
  await syncReceivables(orgId, await refreshed(orgId, touched))
  return { ok: true }
}

// The same targets with paid / credit notes re-read after a write.
async function refreshed(orgId: string, ts: RowTarget[]): Promise<RowTarget[]> {
  if (!ts.length) return []
  const gstins = [...new Set(ts.map(t => t.clientGstin))]
  const now = await loadTargets(orgId, gstins)
  const want = new Set(ts.map(t => t.rowId))
  return now.filter(t => want.has(t.rowId))
}

export async function unconfirmPayment(orgId: string, id: string): Promise<boolean> {
  const p = await Payment.findOneAndUpdate({ orgId, _id: id, status: 'confirmed', source: { $ne: 'sheet' } },
    { $set: { status: 'awaiting', confirmedBy: null, confirmedByName: null, confirmedAt: null } }).lean() as any
  if (!p) return false
  const ids = new Set((p.lines ?? []).map((l: any) => String(l.invoice?.id ?? '')).filter(Boolean))
  const ts = await loadTargets(orgId, p.clientGstins ?? [])
  await syncReceivables(orgId, ts.filter(t => t.ids.some(x => ids.has(x))))
  return true
}

export async function dismissPayment(orgId: string, id: string, reason: string): Promise<boolean> {
  const r = await Payment.updateOne({ orgId, _id: id, status: { $in: ['awaiting', 'parked'] } }, { $set: { status: 'dismissed', dismissedReason: reason } })
  return r.modifiedCount === 1
}

// ---- bank credits: Firstclub (D11, slice 2) -------------------------------------------------------------

export interface BankCredit {
  statementId: string; date: string; description: string; amount: number; utr: string | null
  channel: string; payerLabel: string; clientGstins: string[]
  suggestion: { kind: 'challan' | 'imported'; id: string; invoiceNo: string | null; date: string | null; expected: number } | null
  alternatives: number           // other open invoices the same amount fits
}

// Credits on committed statements whose narration names a bank-only payer, not yet recorded as a payment (by UTR).
export async function bankCredits(orgId: string, since: string = IMPORT_CUTOFF): Promise<BankCredit[]> {
  const stmts = await BankStatement.find({ orgId, status: 'committed', month: { $gte: since.slice(0, 7) } }).select('lines').lean() as any[]
  const out: BankCredit[] = []
  for (const bp of BANK_PAYERS) {
    const raw = stmts.flatMap(s => (s.lines ?? []).map((l: any) => ({ s, l })))
      .filter(({ l }) => l.direction === 'in' && bp.narration.test(`${l.description ?? ''} ${l.counterparty ?? ''}`))
      .map(({ s, l }) => ({ statementId: String(s._id), date: new Date(l.date).toISOString().slice(0, 10), description: String(l.description ?? ''), amount: Number(l.amount) || 0, utr: utrFromText(l.description) ?? utrFromText(l.referenceNo) }))
      .filter(c => c.date >= since && c.amount > 0)
    if (!raw.length) continue
    const utrs = raw.map(c => c.utr).filter(Boolean) as string[]
    const known = new Set((await Payment.find({ orgId, utr: { $in: utrs } }).select('utr').lean() as any[]).map(p => p.utr))
    const fresh = raw.filter(c => !c.utr || !known.has(c.utr)).sort((a, b) => a.date.localeCompare(b.date))
    if (!fresh.length) continue
    const gstins = await gstinsOfChannel(orgId, bp.channel)
    const targets = await loadTargets(orgId, gstins)
    // Oldest credit first, each taking its invoice out of the pool, so two ₹7,468.88 credits suggest two invoices.
    const taken = new Set<string>()
    for (const c of fresh) {
      // Money can't settle an invoice raised after it arrived (a 28 Sep credit once fitted a mid-October invoice).
      const m = matchBankCredit(c.amount, targets.filter(t => !taken.has(t.rowId) && (!t.date || t.date <= c.date)))
      if (m.target) taken.add((m.target as RowTarget).rowId)
      out.push({
        ...c, channel: bp.channel, payerLabel: bp.label, clientGstins: gstins,
        suggestion: m.target ? { kind: m.target.kind, id: m.target.id, invoiceNo: m.target.invoiceNo, date: m.target.date, expected: paySummary(m.target).remaining } : null,
        alternatives: Math.max(0, m.candidates.length - 1),
      })
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date))
}

// A person confirms a bank credit: it becomes a confirmed payment with the split they chose.
export async function confirmBankCredit(
  orgId: string, credit: { statementId: string; utr: string | null; date: string; description: string; amount: number; channel: string },
  input: ConfirmLine[], actor: { uid: string; name: string },
): Promise<{ ok: true; id: string } | { ok: false; error: ConfirmError | 'unknown_credit' | 'duplicate_utr' }> {
  const stmt = await BankStatement.findOne({ orgId, _id: credit.statementId, status: 'committed' }).select('lines').lean() as any
  const line = (stmt?.lines ?? []).find((l: any) => l.direction === 'in' && Math.abs((Number(l.amount) || 0) - credit.amount) < 0.005
    && (credit.utr ? utrFromText(l.description) === credit.utr || utrFromText(l.referenceNo) === credit.utr : String(l.description) === credit.description))
  const bp = BANK_PAYERS.find(b => b.channel === credit.channel)
  if (!line || !bp || !bp.narration.test(`${line.description ?? ''} ${line.counterparty ?? ''}`)) return { ok: false, error: 'unknown_credit' }
  const gstins = await gstinsOfChannel(orgId, bp.channel)
  let created: any
  try {
    created = await Payment.create({
      orgId, source: 'bank', status: 'awaiting', payerName: bp.label, clientGstins: gstins, channel: bp.channel,
      utr: credit.utr, paidOn: new Date(line.date).toISOString().slice(0, 10), amount: Number(line.amount),
      bankLine: { statementId: stmt._id, date: new Date(line.date).toISOString().slice(0, 10), description: line.description ?? null, amount: Number(line.amount) },
      lines: [], createdBy: actor.uid,
    })
  } catch (e: any) {
    if (e?.code === 11000) return { ok: false, error: 'duplicate_utr' }
    throw e
  }
  const r = await confirmPayment(orgId, String(created._id), input, actor)
  if (!r.ok) { await Payment.deleteOne({ _id: created._id, status: 'awaiting' }); return r }
  return { ok: true, id: String(created._id) }
}

// D12: an advice's UTR or amount on a committed statement around its date — "seen in bank". Informational only.
export async function seenInBank(orgId: string, p: { utr: string | null; amount: number; paidOn: string | null }): Promise<{ date: string; description: string } | null> {
  if (!p.paidOn) return null
  const month = p.paidOn.slice(0, 7)
  const stmts = await BankStatement.find({ orgId, status: 'committed', month }).select('lines').lean() as any[]
  const lo = new Date(`${p.paidOn}T00:00:00Z`).getTime() - 3 * 86400000, hi = lo + 7 * 86400000
  const utrs = new Set((p.utr ?? '').split('+').filter(Boolean))
  for (const s of stmts) for (const l of s.lines ?? []) {
    if (l.direction !== 'in') continue
    const u = utrFromText(l.description) ?? utrFromText(l.referenceNo)
    const t = new Date(l.date).getTime()
    if ((u && utrs.has(u)) || (Math.abs((Number(l.amount) || 0) - p.amount) < 0.01 && t >= lo && t <= hi)) {
      return { date: new Date(l.date).toISOString().slice(0, 10), description: String(l.description ?? '') }
    }
  }
  return null
}

// ---- the old sheet's received columns, once (D17) ------------------------------------------------------

export interface BackfillReport { payments: number; lines: number; skippedExisting: number; noAmount: number }

// Every imported invoice with a received amount becomes a confirmed 'sheet' payment, grouped by UTR (Noice paid
// several sheet invoices with one). Idempotent: a UTR already on a payment, or an invoice already carrying a sheet
// line, is skipped. Receivables are left as the import set them.
export async function backfillSheetPayments(orgId: string, apply: boolean): Promise<BackfillReport> {
  const imps = await ImportedInvoice.find({ orgId, isTest: { $ne: true }, removedAt: null, 'payment.receivedAmount': { $gt: 0 } })
    .select('invoiceNo clientGstin total sheetGrnValue payment').lean() as any[]
  const existingSheet = new Set((await Payment.find({ orgId, source: 'sheet' }).select('lines.invoice.id').lean() as any[])
    .flatMap(p => (p.lines ?? []).map((l: any) => String(l.invoice?.id))))
  const basis = await basisBy(orgId)
  const groups = new Map<string, any[]>()
  let noAmount = 0
  for (const i of imps) {
    if (existingSheet.has(String(i._id))) continue
    const amt = Number(i.payment?.receivedAmount)
    if (!(amt > 0)) { noAmount++; continue }
    const utr = utrFromText(i.payment?.utr) ?? normUtr(i.payment?.txnId) ?? null
    const k = utr ? `u:${utr}` : `i:${i._id}`
    groups.set(k, [...(groups.get(k) ?? []), { ...i, _utr: utr }])
  }
  const utrs = [...groups.keys()].filter(k => k.startsWith('u:')).map(k => k.slice(2))
  const known = new Set((await Payment.find({ orgId, utr: { $in: utrs } }).select('utr').lean() as any[]).map(p => p.utr))
  let payments = 0, lines = 0, skippedExisting = 0
  for (const list of groups.values()) {
    const utr = list[0]._utr as string | null
    if (utr && known.has(utr)) { skippedExisting++; continue }
    // Stored as the import read it: YYYY-MM-DD, or the sheet's DD-MM-YYYY (new Date() would read 11-10-2026 as
    // 10 Nov), sometimes two dates in one cell.
    const days = (s: any) => (String(s ?? '').match(/\d{4}-\d{2}-\d{2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4}/g) ?? [])
      .map(d => /^\d{4}-/.test(d) ? d : parseSheetDate(d)).filter((d): d is string => !!d)
    const paidOn = list.flatMap(i => days(i.payment?.receivedOn)).sort().pop() ?? null
    const doc = {
      orgId, source: 'sheet', status: 'confirmed', payerName: 'Invoice sheet', clientGstins: [...new Set(list.map(i => i.clientGstin))],
      utr, paidOn, amount: r2(list.reduce((s, i) => s + Number(i.payment.receivedAmount), 0)),
      lines: list.map(i => ({
        rawInvoiceNo: i.invoiceNo, amount: r2(Number(i.payment.receivedAmount)),
        tds: tdsOn(basis.get(i.clientGstin) === 'grn' && Number(i.sheetGrnValue) > 0 ? Number(i.sheetGrnValue) : Number(i.total) || 0, 1 / 1.05),
        invoice: { kind: 'imported', id: i._id, invoiceNo: i.invoiceNo, clientGstin: i.clientGstin }, suggestedBy: 'sheet',
      })),
      confirmedBy: 'sheet-import', confirmedByName: 'Invoice sheet', confirmedAt: new Date(),
    }
    payments++; lines += list.length
    if (apply) await Payment.create(doc as any)
  }
  return { payments, lines, skippedExisting, noAmount }
}

// ---- TDS by client and quarter (slice 3) ---------------------------------------------------------------

export interface TdsRow { clientGstin: string; customer: string; quarter: string; tds: number; payments: number; invoices: number }

// Indian FY quarters: Q1 Apr–Jun … Q4 Jan–Mar. "2026-27 Q3".
export function fyQuarter(day: string): string {
  const [y, m] = day.split('-').map(Number)
  const fy = m >= 4 ? y : y - 1
  const q = m >= 4 && m <= 6 ? 1 : m <= 9 && m >= 7 ? 2 : m >= 10 ? 3 : 4
  return `${fy}-${String((fy + 1) % 100).padStart(2, '0')} Q${q}`
}

export async function tdsSummary(orgId: string): Promise<TdsRow[]> {
  const pays = await Payment.find({ orgId, status: 'confirmed', paidOn: { $ne: null } }).select('source paidOn lines.tds lines.rawTds lines.invoice').lean() as any[]
  const terms = await ClientTerms.find({ orgId }).select('clientGstin shortName clientName').lean() as any[]
  const nameOf = new Map(terms.map(t => [String(t.clientGstin), t.shortName || t.clientName || t.clientGstin]))
  // TDS once per invoice. A part payment carries the invoice's whole computed TDS, so two Noice advices for MS1199 must
  // not count it twice; Eternal PRINTS the TDS of each part, so those add up. The old sheet only counts for invoices no
  // advice or bank credit has recorded (they describe the same money). Filed in the quarter of the latest payment.
  type Inv = { gstin: string; printed: number; computed: number; sheet: number; on: string; sheetOn: string; pays: Set<string>; sheetPays: Set<string> }
  const byInv = new Map<string, Inv>()
  for (const p of pays) for (const l of p.lines ?? []) {
    const g = l.invoice?.clientGstin, id = l.invoice?.id ? String(l.invoice.id) : null
    if (!g || !id) continue
    const v = byInv.get(id) ?? { gstin: g, printed: 0, computed: 0, sheet: 0, on: '', sheetOn: '', pays: new Set(), sheetPays: new Set() }
    const tds = Number(l.tds) || 0
    if (p.source === 'sheet') { v.sheet = Math.max(v.sheet, tds); v.sheetOn = p.paidOn > v.sheetOn ? p.paidOn : v.sheetOn; v.sheetPays.add(String(p._id)) }
    else {
      if (l.rawTds != null) v.printed += Number(l.rawTds) || 0; else v.computed = Math.max(v.computed, tds)
      v.on = p.paidOn > v.on ? p.paidOn : v.on; v.pays.add(String(p._id))
    }
    byInv.set(id, v)
  }
  const m = new Map<string, TdsRow & { _p: Set<string> }>()
  for (const v of byInv.values()) {
    const own = v.pays.size > 0
    const tds = own ? (v.printed > 0 ? v.printed : v.computed) : v.sheet
    if (!(tds > 0)) continue
    const quarter = fyQuarter(own ? v.on : v.sheetOn)
    const k = `${v.gstin}|${quarter}`
    const row = m.get(k) ?? { clientGstin: v.gstin, customer: nameOf.get(v.gstin) ?? v.gstin, quarter, tds: 0, payments: 0, invoices: 0, _p: new Set() }
    row.tds = r2(row.tds + tds); row.invoices++
    for (const x of own ? v.pays : v.sheetPays) row._p.add(x)
    m.set(k, row)
  }
  return [...m.values()].map(({ _p, ...r }) => ({ ...r, payments: _p.size }))
    .sort((a, b) => b.quarter.localeCompare(a.quarter) || a.customer.localeCompare(b.customer))
}

export { payTolerance }
