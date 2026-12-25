import { Response } from 'express'
import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import ClientTerms from '../models/ClientTerms'
import Vendor from '../models/Vendor'
import GrnReceipt from '../models/GrnReceipt'
import CreditNote from '../models/CreditNote'
import { computePoTotals } from './poTotals'
import { challanDispatchedValue } from './grnReconcile'
import { dispatchedForPo } from './poCloseout'
import { isPoClosed } from './dispatchOps'

// Generation + lifecycle for the operational AR/AP ledger. Entries are upserted idempotently per
// source document (challan / material PO). Kept intentionally thin — the only human action is
// settle/unsettle (open ↔ settled). Amounts snapshot at event time.

export interface OrgTermDefaults { receivable: number; payable: number }

// Party-specific term wins when it is a finite number (including 0 = pay on receipt); else org default.
export function resolveTermsDays(kind: 'receivable' | 'payable', partyDays: number | null | undefined, defaults: OrgTermDefaults): number {
  if (partyDays != null && Number.isFinite(partyDays)) return partyDays
  return kind === 'receivable' ? defaults.receivable : defaults.payable
}

export function dueFrom(issuedAt: Date, termsDays: number): Date {
  return new Date(issuedAt.getTime() + termsDays * 24 * 60 * 60 * 1000)
}

async function orgConfig(orgId: string): Promise<{ defaults: OrgTermDefaults; orgGstin?: string }> {
  const org = await Organization.findOne({ slug: orgId }).select('settings company').lean() as any
  const s = org?.settings ?? {}
  return { defaults: { receivable: s.defaultReceivableTermsDays ?? 0, payable: s.defaultPayableTermsDays ?? 0 }, orgGstin: org?.company?.gstin }
}

// Grand total of a material PO. `useReceived` bills the qty ACTUALLY received rather than ordered —
// used when a PO is finalised (fully received, or short-closed with a shortfall) so the payable owed
// matches the goods that came in, never the full order. For a fully-received PO the two are equal.
function poGrandTotal(po: any, orgGstin?: string, vendorGstin?: string, useReceived = false): number {
  const lines = (po.lines ?? []).map((l: any) => ({
    name: '', qty: useReceived ? Math.max(0, l.qtyReceived ?? 0) : l.qtyOrdered,
    unitCost: l.unitCost ?? l.estUnitCost, gstRate: l.gstRate,
  }))
  return computePoTotals(lines, orgGstin, vendorGstin).grandTotal
}

// AR: a finalized/dispatched challan → an open receivable due dispatchedAt + client terms.
// Option A "GRN short-receipt credit note" (per PO). Once a PO is CLOSED and has a GRN, book ONE
// negative receivable = the reconciliation gap (dispatched − received, shortfall only) so net AR for
// the PO drops to the GRN-acknowledged value. The per-challan dispatch receivables stay intact
// (auditable); this credit nets them down. Keyed to the GrnReceipt (one per PO) → idempotent, and
// recomputed on every GRN change and at PO close. No dueDate: it reduces AR outstanding, stays out of
// the collection timeline, and is never nudged/dunned (those require a dueDate). Excess receipt never
// credits (gap floored at 0). Safe to call for any PO — it self-gates on "closed AND has a GRN".
export async function reconcileReceivableCreditForPo(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const gr = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('_id clientName reconciliation grns').lean() as any
  if (!gr?._id) return
  const key: any = { orgId, 'source.kind': 'grn_credit', 'source.id': gr._id }
  const cancel = () => AccountEntry.updateOne(key, { $set: { amount: 0, status: 'cancelled' } })
  const hasGrn = Array.isArray(gr.grns) && gr.grns.length > 0 && gr.reconciliation != null
  if (!hasGrn || !(await isPoClosed(orgId, poNumber, clientGstin))) { await cancel(); return }
  const d = await dispatchedForPo(orgId, poNumber, clientGstin)
  const rawGap = d.receivedValue == null ? 0 : Math.max(0, Math.round((d.value - d.receivedValue) * 100) / 100)
  // Credit notes we have ISSUED against this PO's debit notes are the real, document-backed credit for (part
  // of) the same gap, and each books its own AR entry (kind 'credit_note'). This estimate keeps only the
  // remainder, so one shortfall is never credited twice. Sub-₹1 remainders are rounding between our
  // reconciliation prices and their debit note — not a real gap. (Spec §6 / open item 3.)
  const issued = await CreditNote.find({ orgId, clientGstin, 'debitNote.poNo': poNumber, status: { $in: ['confirmed', 'exported'] } }).select('totals.total').lean() as any[]
  const covered = Math.round(issued.reduce((s, c) => s + (c.totals?.total ?? 0), 0) * 100) / 100
  const gap = Math.max(0, Math.round((rawGap - covered) * 100) / 100)
  if (gap < 1) { await cancel(); return }
  await AccountEntry.findOneAndUpdate(key, { $set: {
    orgId, type: 'receivable',
    party: { gstin: clientGstin, name: gr.clientName ?? null },
    source: { kind: 'grn_credit', id: gr._id, ref: poNumber },
    amount: -gap, status: 'open', dueDate: null, termsDays: 0,
    note: `GRN short-receipt: dispatched ₹${Math.round(d.value)}, client acknowledged ₹${Math.round(d.receivedValue as number)}`
      + (covered ? `, ₹${Math.round(covered)} already covered by credit notes` : '') + ` — AR reduced by ₹${Math.round(gap)}.`,
  } }, { upsert: true, setDefaultsOnInsert: true })
}

// AR for an issued credit note (slice 4): a negative receivable for the credit total, netting against the bill
// the client's deduction landed on (D7). Like grn_credit: no dueDate — it reduces AR outstanding, stays out of
// the collection timeline and is never dunned. Idempotent on the credit note, so the daily sweep can re-run it
// to heal a confirm whose AR write failed. Then re-derives this PO's grn_credit so the two never double up.
export async function upsertReceivableForCreditNote(orgId: string, cn: any): Promise<void> {
  if (!cn?._id || !['confirmed', 'exported'].includes(cn.status)) return
  const bill = (cn.debitNote?.appliedBills ?? [])[0]
  const appliesTo = bill
    ? { invoiceNo: bill.invoiceNo, challanId: bill.challanId ?? null }
    : { invoiceNo: cn.invoiceNo, challanId: cn.challanId ?? null }   // no applied bill printed → the original
  const bills = (cn.debitNote?.appliedBills ?? []) as any[]
  const others = bills.slice(1).map((b: any) => `${b.invoiceNo} ₹${b.amount}`)
  // Several bills whose parts add up to the credit: each part lands on its own bill. Otherwise the whole on the first.
  const total = cn.totals?.total ?? 0
  const splits = bills.length > 1 && Math.abs(bills.reduce((s, b) => s + (Number(b.amount) || 0), 0) - total) <= 1
    ? bills.map(b => ({ invoiceNo: b.invoiceNo, challanId: b.challanId ?? null, amount: Number(b.amount) })) : null
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'credit_note', 'source.id': cn._id },
    { $set: {
        orgId, type: 'receivable',
        party: { gstin: cn.invoiceClientGstin || cn.clientGstin, name: cn.clientName },
        source: { kind: 'credit_note', id: cn._id, ref: cn.creditNoteNo },
        appliesTo, appliesSplit: splits, amount: -total, issuedAt: cn.creditNoteDate, termsDays: 0, dueDate: null,
        note: `${cn.kind === 'non_gst' ? 'Non-GST credit note' : 'Credit note'} ${cn.creditNoteNo} against invoice ${cn.invoiceNo} (debit note ${cn.debitNote?.number}); their deduction applied to ${appliesTo.invoiceNo}`
          + (others.length ? ` and ${others.join(', ')}` : '') + '.',
      },
      $setOnInsert: { status: 'open' } },   // never reopen one a human has marked applied
    { upsert: true, setDefaultsOnInsert: true })
  if (cn.debitNote?.poNo && cn.clientGstin) await reconcileReceivableCreditForPo(orgId, cn.debitNote.poNo, cn.clientGstin)
}

export async function upsertReceivableForChallan(orgId: string, challan: any): Promise<void> {
  const amount = challanDispatchedValue(challan.lines ?? [], challan.gstMode ?? 'intra')
  const { defaults } = await orgConfig(orgId)
  const ct = await ClientTerms.findOne({ orgId, clientGstin: challan.clientGstin }).lean() as any
  const termsDays = resolveTermsDays('receivable', ct?.paymentTermsDays, defaults)
  const issuedAt: Date = challan.dispatchedAt ?? new Date()
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'challan', 'source.id': challan._id },
    { $set: {
        orgId, type: 'receivable',
        party: { gstin: challan.clientGstin, name: challan.clientName },
        source: { kind: 'challan', id: challan._id, ref: challan.challanNo },
        amount, issuedAt, termsDays, dueDate: dueFrom(issuedAt, termsDays), status: 'open',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// AP committed: a newly-approved PO → a committed payable (no due date, not in the dated timeline).
export async function upsertPayableCommittedForPo(orgId: string, po: any): Promise<void> {
  const { defaults, orgGstin } = await orgConfig(orgId)
  const vendor = await Vendor.findOne({ _id: po.vendorId, orgId }).lean() as any
  const amount = poGrandTotal(po, orgGstin, vendor?.gstin)
  const termsDays = resolveTermsDays('payable', vendor?.paymentTermsDays, defaults)
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'material_po', 'source.id': po._id },
    { $set: {
        orgId, type: 'payable',
        party: { gstin: vendor?.gstin, name: vendor?.name },
        source: { kind: 'material_po', id: po._id, ref: po.poNumber },
        amount, termsDays,
      },
      $setOnInsert: { status: 'committed' } }, // never demote an already-open (received) payable
    { upsert: true, setDefaultsOnInsert: true })
}

// AP due: a closed PO (fully received, or short-closed) → payable flips to open, amount = actual cost
// of what was RECEIVED, due receivedAt + terms. Receipt-based so a short-close never over-bills.
export async function markPayableDueForPo(orgId: string, po: any): Promise<void> {
  const { defaults, orgGstin } = await orgConfig(orgId)
  const vendor = await Vendor.findOne({ _id: po.vendorId, orgId }).lean() as any
  const amount = poGrandTotal(po, orgGstin, vendor?.gstin, true)
  const termsDays = resolveTermsDays('payable', vendor?.paymentTermsDays, defaults)
  const issuedAt: Date = po.receivedAt ?? new Date()
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'material_po', 'source.id': po._id },
    { $set: {
        orgId, type: 'payable',
        party: { gstin: vendor?.gstin, name: vendor?.name },
        source: { kind: 'material_po', id: po._id, ref: po.poNumber },
        amount, termsDays, issuedAt, dueDate: dueFrom(issuedAt, termsDays), status: 'open',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// AP restated: the PO's prices changed after the payable was already booked. A fat-fingered rate is
// normally only caught when the ₹ lands on the Payables page, long after approve/close snapshotted it
// — so this re-snapshots ONLY the amount. A price correction restates what is owed; it must never move
// the PO through its lifecycle: no reopening a closed PO, no un-settling one that has already been
// paid. Bills the RECEIVED qty once the PO is closed and the ORDERED qty while it is still live,
// mirroring markPayableDueForPo / upsertPayableCommittedForPo exactly — so the restated figure is the
// one those hooks would have produced had the price been right. No-ops when the PO never booked a
// payable (still a draft) or its entry was cancelled. Returns the amount it wrote.
export async function refreshPayableAmountForPo(orgId: string, po: any): Promise<number> {
  const { orgGstin } = await orgConfig(orgId)
  const vendor = await Vendor.findOne({ _id: po.vendorId, orgId }).lean() as any
  const amount = poGrandTotal(po, orgGstin, vendor?.gstin, String(po.status) === 'closed')
  await AccountEntry.updateOne(
    { orgId, 'source.kind': 'material_po', 'source.id': po._id, status: { $ne: 'cancelled' } },
    { $set: { amount } })
  return amount
}

// AP for a repair: a logged repair with a cost → an open payable due performedAt + vendor/default
// terms. Party is the repair vendor when one is chosen, else the free-text performer. Idempotent on
// the repair log's id, so re-saving the same repair updates rather than duplicates the payable.
export async function upsertPayableForRepair(
  orgId: string,
  log: { _id: any; target?: string; externalPerformer?: string; performedAt?: Date; details?: { cost?: number } },
  vendor?: { gstin?: string; name?: string; paymentTermsDays?: number } | null,
): Promise<void> {
  const { defaults } = await orgConfig(orgId)
  const amount = Number(log.details?.cost) || 0
  const termsDays = resolveTermsDays('payable', vendor?.paymentTermsDays, defaults)
  const issuedAt: Date = log.performedAt ?? new Date()
  const partyName = vendor?.name || log.externalPerformer || 'Repair'
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'repair', 'source.id': log._id },
    { $set: {
        orgId, type: 'payable',
        party: { gstin: vendor?.gstin, name: partyName },
        source: { kind: 'repair', id: log._id, ref: `Repair · ${log.target || partyName}` },
        amount, termsDays, issuedAt, dueDate: dueFrom(issuedAt, termsDays), status: 'open',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// AP for a reimbursement: an approved claim → an open payable owed to the employee, due approvedAt +
// the org's default payable terms (typically 0 = pay on approval). Party is the submitter (no GSTIN —
// it's a person, not a vendor). Idempotent on the claim id, so re-approving updates rather than
// duplicates the payable; on reject-after-approve the entry is cancelled via cancelEntryForSource.
export async function upsertPayableForReimbursement(
  orgId: string,
  claim: { _id: any; submittedByName?: string; total?: number; decidedAt?: Date },
): Promise<void> {
  const { defaults } = await orgConfig(orgId)
  const amount = Number(claim.total) || 0
  const termsDays = defaults.payable
  const issuedAt: Date = claim.decidedAt ?? new Date()
  const partyName = claim.submittedByName || 'Reimbursement'
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'reimbursement', 'source.id': claim._id },
    { $set: {
        orgId, type: 'payable',
        party: { name: partyName },
        source: { kind: 'reimbursement', id: claim._id, ref: `Reimbursement · ${partyName}` },
        amount, termsDays, issuedAt, dueDate: dueFrom(issuedAt, termsDays), status: 'open',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// AP settled for a business expense: the money already left the business account, so we post
// a payable that is SETTLED on arrival (party = the payee). Idempotent on the expense id, so
// re-logging (resubmit after a fix) refreshes the amount rather than duplicating. A settled entry is
// deliberately ignored by the forward Cash-Flow projection (it already happened) but still appears in
// the payables paper trail; on reject/withdraw it is cancelled via cancelEntryForSource.
export async function upsertSettledCashOutForExpense(
  orgId: string,
  exp: { _id: any; payee?: string; purpose?: string; categoryLabel?: string; loggedByName?: string; total?: number; loggedAt?: Date },
): Promise<void> {
  const amount = Number(exp.total) || 0
  const paidAt: Date = exp.loggedAt ?? new Date()
  // Name the entry meaningfully: who we paid, else what it was for (recurring template label), else category.
  const partyName = exp.payee || exp.purpose || exp.categoryLabel || 'Expense'
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'expense', 'source.id': exp._id },
    { $set: {
        orgId, type: 'payable',
        party: { name: partyName },
        source: { kind: 'expense', id: exp._id, ref: `Expense · ${partyName}` },
        amount, termsDays: 0, issuedAt: paidAt,
        status: 'settled', settledAt: paidAt, settledBy: exp.loggedByName || '',
        note: 'Paid from business account',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// AP OPEN for an owed-later expense (a bill entered but not yet paid). Posts an open payable with the
// user-supplied due date, so it appears in Payables + the forward Cash-Flow projection. Marked paid →
// settleEntry; rejected/withdrawn → cancelEntryForSource. Idempotent on the expense id.
export async function upsertPayableForExpense(
  orgId: string,
  exp: { _id: any; payee?: string; purpose?: string; categoryLabel?: string; total?: number; dueDate?: Date | null; issuedAt?: Date },
): Promise<void> {
  const amount = Number(exp.total) || 0
  const due = exp.dueDate ?? null
  const partyName = exp.payee || exp.purpose || exp.categoryLabel || 'Expense'
  await AccountEntry.findOneAndUpdate(
    { orgId, 'source.kind': 'expense', 'source.id': exp._id },
    { $set: {
        orgId, type: 'payable',
        party: { name: partyName },
        source: { kind: 'expense', id: exp._id, ref: `Expense · ${partyName}` },
        amount, termsDays: 0, issuedAt: exp.issuedAt ?? new Date(), dueDate: due,
        status: 'open', settledAt: null, note: 'Owed — bill entered',
      } },
    { upsert: true, setDefaultsOnInsert: true })
}

// Source voided (PO rejected/deleted, claim rejected after approve, expense rejected/withdrawn) →
// cancel the entry (kept for history, out of cash flow).
export async function cancelEntryForSource(orgId: string, kind: 'challan' | 'material_po' | 'repair' | 'reimbursement' | 'expense', id: unknown): Promise<void> {
  const query: Record<string, unknown> = { orgId, 'source.kind': kind, 'source.id': id }
  await AccountEntry.findOneAndUpdate(query, { $set: { status: 'cancelled' } })
}

// Settle the open entry backing a given source doc (used when an owed-later expense is marked paid).
export async function settleEntryForSource(res: Response, kind: 'expense', sourceId: unknown): Promise<boolean> {
  const query: Record<string, unknown> = {
    orgId: res.locals.orgId, 'source.kind': kind, 'source.id': sourceId, status: { $in: ['open', 'committed'] },
  }
  const entry = await AccountEntry.findOne(query).select('_id')
  if (!entry) return false
  return settleEntry(res, String(entry._id))
}

// Human marks an entry paid/received. Returns false if not found / not settleable.
export async function settleEntry(res: Response, id: string, note?: string): Promise<boolean> {
  const r = await AccountEntry.findOneAndUpdate(
    { _id: id, orgId: res.locals.orgId, status: { $in: ['open', 'committed'] } },
    { $set: { status: 'settled', settledAt: new Date(), settledBy: res.locals.displayName || res.locals.uid, ...(note ? { note } : {}) } })
  return !!r
}

// Undo a settle — restore to open (if it has a due date) else committed.
export async function unsettleEntry(res: Response, id: string): Promise<boolean> {
  const e = await AccountEntry.findOne({ _id: id, orgId: res.locals.orgId, status: 'settled' })
  if (!e) return false
  e.set({ status: e.get('dueDate') ? 'open' : 'committed' })
  e.set('settledAt', undefined); e.set('settledBy', undefined)
  await e.save()
  return true
}
