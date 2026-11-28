import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import CreditNote from '../models/CreditNote'
import ImportedInvoice from '../models/ImportedInvoice'
import Organization from '../models/Organization'
import { assignNonGstCreditNoteNo } from './challanNumber'
import { upsertReceivableForCreditNote } from './accountEntries'
import { looseInvoiceKey } from './grnParse'
import { loadTargets } from './payments'
import { paySummary, payTolerance } from './paymentMatch'

// Non-GST credit notes (2026-11-28): FirstClub's monthly promotion discount arrives as a debit note with no GST,
// naming no PO or invoice, and comes off whichever payment they make next. The confirmer types the invoice it came
// off; MFlow finds that invoice and says whether its payment is short by about the note's amount. The fit is
// advice, never a gate — the payment may not have arrived yet. Then a credit note in the FCN series, no tax.

const r2 = (n: number) => Math.round(n * 100) / 100
const LOCK_MS = 60_000

export type Fit = 'fits' | 'no_payment' | 'paid_in_full' | 'differs' | 'not_tracked'
export interface InvoiceCheck {
  kind: 'challan' | 'imported'; id: string; invoiceNo: string; invoiceDate: string | null
  clientGstin: string; customer: string | null     // whose invoice: may be the same company's other registration
  invoiceValue: number | null; grnValue: number | null
  expected: number | null; paid: number | null; shortBy: number | null   // shortBy: what the invoice's payment still lacks
  fit: Fit
}

// Pure: does the invoice's shortfall look like this deduction?
export function fitOf(s: { paid: number; remaining: number }, noteTotal: number): Exclude<Fit, 'not_tracked'> {
  if (s.paid <= 0) return 'no_payment'
  if (Math.abs(s.remaining - noteTotal) <= payTolerance(noteTotal)) return 'fits'
  if (Math.abs(s.remaining) <= payTolerance(s.paid)) return 'paid_in_full'
  return 'differs'
}

// Every GSTIN of the company that raised the note: the same PAN (GSTIN characters 3–12). FirstClub Bangalore's
// DN-02790 came off a payment for FirstClub Hyderabad's MS1154 — one company, two registrations.
async function sameCompany(orgId: string, clientGstin: string): Promise<string[]> {
  const pan = clientGstin.slice(2, 12).toUpperCase()
  const [a, b] = await Promise.all([Challan.distinct('clientGstin', { orgId }), ClientTerms.distinct('clientGstin', { orgId })]) as [string[], string[]]
  return [...new Set([clientGstin, ...[...a, ...b].filter(g => g && g.slice(2, 12).toUpperCase() === pan)])]
}

// The invoice a typed number names, for the note's company. Payment-tracked invoices (from the import cutoff) come
// with their payment position; an older one MFlow still holds is found, but its payment cannot be checked.
export async function checkInvoice(orgId: string, clientGstin: string, typed: string, noteTotal: number): Promise<InvoiceCheck | null> {
  const key = looseInvoiceKey(typed)
  if (!key) return null
  const gstins = await sameCompany(orgId, clientGstin)
  const names = new Map((await ClientTerms.find({ orgId, clientGstin: { $in: gstins } }).select('clientGstin shortName clientName').lean() as any[])
    .map(c => [c.clientGstin, c.shortName || c.clientName || null]))
  const t = (await loadTargets(orgId, gstins)).find(x => x.invoiceNo && looseInvoiceKey(x.invoiceNo) === key)
  if (t) {
    const s = paySummary(t)
    return {
      kind: t.kind, id: t.id, invoiceNo: t.invoiceNo!, invoiceDate: t.date, clientGstin: t.clientGstin, customer: t.customer || names.get(t.clientGstin) || null,
      invoiceValue: t.invoiceValue, grnValue: t.grnValue,
      expected: s.expected, paid: s.paid, shortBy: s.remaining, fit: fitOf(s, noteTotal),
    }
  }
  const chs = await Challan.find({ orgId, clientGstin: { $in: gstins }, status: { $in: DISPATCHED_STATUSES }, externalInvoiceNo: { $nin: [null, ''] } })
    .select('externalInvoiceNo dispatchedAt clientGstin').lean() as any[]
  const ch = chs.find(c => looseInvoiceKey(c.externalInvoiceNo) === key)
  if (ch) return {
    kind: 'challan', id: String(ch._id), invoiceNo: ch.externalInvoiceNo, invoiceDate: ch.dispatchedAt ? new Date(ch.dispatchedAt).toISOString().slice(0, 10) : null,
    clientGstin: ch.clientGstin, customer: names.get(ch.clientGstin) ?? null,
    invoiceValue: null, grnValue: null, expected: null, paid: null, shortBy: null, fit: 'not_tracked',
  }
  const imp = await ImportedInvoice.findOne({ orgId, clientGstin: { $in: gstins }, looseKey: key, removedAt: null }).select('invoiceNo invoiceDate total clientGstin').lean() as any
  if (imp) return {
    kind: 'imported', id: String(imp._id), invoiceNo: imp.invoiceNo, invoiceDate: imp.invoiceDate,
    clientGstin: imp.clientGstin, customer: names.get(imp.clientGstin) ?? null,
    invoiceValue: imp.total ?? null, grnValue: null, expected: null, paid: null, shortBy: null, fit: 'not_tracked',
  }
  return null
}

export type NonGstConfirmError = 'not_found' | 'not_awaiting' | 'not_non_gst' | 'invoice_not_found' | 'company_profile_incomplete'

export async function confirmNonGstCreditNote(
  orgId: string, id: string, typedInvoiceNo: string, actor: { uid: string; name: string }, now: Date = new Date(),
): Promise<{ ok: true; creditNoteNo: string } | { ok: false; error: NonGstConfirmError }> {
  const row = await CreditNote.findOne({ _id: id, orgId }).lean() as any
  if (!row) return { ok: false, error: 'not_found' }
  if (row.status !== 'awaiting_confirmation') return { ok: false, error: 'not_awaiting' }
  if (row.kind !== 'non_gst' || !row.clientGstin) return { ok: false, error: 'not_non_gst' }
  const dn = row.debitNote ?? {}
  const inv = await checkInvoice(orgId, row.clientGstin, typedInvoiceNo, Number(dn.total) || 0)
  if (!inv) return { ok: false, error: 'invoice_not_found' }

  const org = await Organization.findOne({ slug: orgId }).select('company').lean() as any
  const co = org?.company ?? {}
  if (!co.legalName || !co.gstin || !co.billingAddress) return { ok: false, error: 'company_profile_incomplete' }

  const locked = await CreditNote.findOneAndUpdate(
    { _id: id, orgId, status: 'awaiting_confirmation', $or: [{ confirmingAt: null }, { confirmingAt: { $lt: new Date(now.getTime() - LOCK_MS) } }] },
    { $set: { confirmingAt: now } },
  )
  if (!locked) return { ok: false, error: 'not_awaiting' }

  const clientGstin = row.clientGstin
  await ClientTerms.updateOne({ orgId, clientGstin }, { $setOnInsert: { clientName: dn.issuer?.name ?? row.clientName, createdBy: actor.uid } }, { upsert: true })
    .catch((e: any) => { if (e?.code !== 11000) throw e })
  if (dn.issuer?.address) await ClientTerms.updateOne({ orgId, clientGstin, $or: [{ address: { $exists: false } }, { address: null }, { address: '' }] }, { $set: { address: dn.issuer.address } })
  const terms = await ClientTerms.findOne({ orgId, clientGstin }).select('address').lean() as any

  const lines = (dn.lines ?? []).map((l: any) => ({
    clientSku: null, productLabel: l.description, hsn: null, units: l.units, rate: l.rate, gstRate: 0,
    taxable: l.amount, cgst: 0, sgst: 0, igst: 0, invoiceRate: null,
  }))
  const totals = { taxable: dn.taxable, cgst: 0, sgst: 0, igst: 0, adjustment: r2(Number(dn.adjustment) || 0), total: dn.total }
  const creditNoteNo = await assignNonGstCreditNoteNo(orgId, now)
  await CreditNote.updateOne({ _id: id, confirmingAt: now }, {
    $set: {
      status: 'confirmed', creditNoteNo, creditNoteDate: now,
      challanId: inv.kind === 'challan' ? inv.id : null,
      importedInvoiceId: inv.kind === 'imported' ? inv.id : null,
      invoiceNo: inv.invoiceNo, invoiceClientGstin: inv.clientGstin, invoiceDate: inv.invoiceDate ? new Date(`${inv.invoiceDate}T00:00:00+05:30`) : null, suggestedBy: null,
      seller: { legalName: co.legalName, gstin: co.gstin, address: co.billingAddress },
      party: { name: dn.issuer?.name ?? row.clientName, gstin: clientGstin, address: terms?.address ?? null },
      gstMode: null, lines, totals,
      confirmedBy: actor.uid, confirmedByName: actor.name, confirmedAt: now, confirmingAt: null,
    },
  })
  // The deduction comes off that invoice's receivable, so B2B Billing reads its payment as complete.
  try { await upsertReceivableForCreditNote(orgId, await CreditNote.findById(id).lean()) }
  catch (err) { console.error('[credit-note] AR booking failed — sweep will retry', { orgId, id }, err) }
  return { ok: true, creditNoteNo }
}
