import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import CreditNote from '../models/CreditNote'
import Organization from '../models/Organization'
import { assignCreditNoteNo } from './challanNumber'
import { upsertReceivableForCreditNote } from './accountEntries'
import { checkLines, importedCandidate, type Candidate } from './creditNoteMatch'
import { invoiceNoKeys } from './grnParse'
import { isPlaceholderInvoiceNo } from './invoiceAttribution'

// Confirm a debit note into a numbered credit note (slice 2). Everything that can refuse runs BEFORE the
// number is taken, so a refusal never leaves a gap in the CN series. Then: take a short lock on the row, take
// the number, write the snapshot (D13) — figures from the debit note (D6), identity from our invoice line, our
// legal identity from Company Profile, theirs from ClientTerms (D19).

const r2 = (n: number) => Math.round(n * 100) / 100
const LOCK_MS = 60_000

export type ConfirmError =
  | 'not_found' | 'not_awaiting' | 'invoice_not_found' | 'invoice_no_missing' | 'line_not_on_invoice'
  | 'hsn_missing' | 'mixed_gst_rates' | 'no_tax' | 'company_profile_incomplete'

// Pure: the single GST rate and mode a debit note's tax rows describe. Intra = CGST + SGST at equal halves;
// inter = IGST. More than one rate per kind (a mixed-rate note) is refused in v1 rather than guessed.
export function taxShape(rows: { kind: string; rate: number }[]): { gstRate: number; mode: 'intra' | 'inter' } | 'mixed_gst_rates' | 'no_tax' {
  if (!rows.length) return 'no_tax'
  const rates = (k: string) => [...new Set(rows.filter(r => r.kind === k).map(r => r.rate))]
  const igst = rates('igst'), cgst = rates('cgst'), sgst = rates('sgst')
  if (igst.length && (cgst.length || sgst.length)) return 'mixed_gst_rates'
  if (igst.length) return igst.length === 1 ? { gstRate: igst[0], mode: 'inter' } : 'mixed_gst_rates'
  if (cgst.length !== 1 || sgst.length !== 1 || cgst[0] !== sgst[0]) return 'mixed_gst_rates'
  return { gstRate: cgst[0] * 2, mode: 'intra' }
}

// Pure: split each tax head's TOTAL across the lines in proportion to taxable value, in whole paise, so the
// lines add up exactly to the debit note's own tax (largest-remainder). Taxing each line separately and
// rounding drifts by a paisa from a total taxed once on the sub total (Finding 7) — e.g. 25.34 + 10.48 = 35.82
// against their 35.81 — and a credit note whose columns don't foot is a document a CA has to query.
export function allocateTax(taxables: number[], total: number): number[] {
  const base = taxables.reduce((s, t) => s + t, 0)
  const paise = Math.round(total * 100)
  if (!base || !paise) return taxables.map(() => 0)
  const raw = taxables.map(t => (paise * t) / base)
  const out = raw.map(Math.floor)
  let left = paise - out.reduce((s, p) => s + p, 0)
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1])
  for (const [, i] of order) { if (left <= 0) break; out[i]++; left-- }
  return out.map(p => p / 100)
}

// `target`: a dispatch id (string, or { kind: 'challan' }), or { kind: 'imported' } — an invoice made outside MFlow
// (the old invoice sheet). A sheet invoice has no lines, so the credit note's identity (label, HSN) comes from the
// debit note's SKUs via the SKU master and our last dispatch of each (creditNoteMatch.sheetInvoiceLines).
export async function confirmCreditNote(
  orgId: string, id: string, target: string | { kind: 'challan' | 'imported'; id: string }, actor: { uid: string; name: string }, now: Date = new Date(),
  suggestedBy: 'invoice_no' | 'po_no' | null = null,   // what pre-selected this invoice; null = a human picked it
): Promise<{ ok: true; creditNoteNo: string } | { ok: false; error: ConfirmError }> {
  const row = await CreditNote.findOne({ _id: id, orgId }).lean() as any
  if (!row) return { ok: false, error: 'not_found' }
  if (row.status !== 'awaiting_confirmation') return { ok: false, error: 'not_awaiting' }

  const t = typeof target === 'string' ? { kind: 'challan' as const, id: target } : target
  const dn = row.debitNote
  let cand: Candidate
  let invoiceDate: Date | null
  if (t.kind === 'imported') {
    const c = await importedCandidate(orgId, row.clientGstin, t.id, dn.lines ?? [])
    if (!c) return { ok: false, error: 'invoice_not_found' }
    cand = c
    invoiceDate = c.invoiceDate ? new Date(c.invoiceDate) : null
  } else {
    const challan = await Challan.findOne({ _id: t.id, orgId, clientGstin: row.clientGstin, status: { $in: DISPATCHED_STATUSES } }).lean() as any
    if (!challan) return { ok: false, error: 'invoice_not_found' }
    cand = {
      kind: 'challan', challanId: String(challan._id), invoiceDate: null, poNumbers: challan.poNumbers ?? [], via: ['manual'],
      // D23: a credit note must cite the original invoice — no real number, no credit note.
      invoiceNo: challan.externalInvoiceNo && !isPlaceholderInvoiceNo(challan.externalInvoiceNo) ? String(challan.externalInvoiceNo) : null,
      lines: (challan.lines ?? []).map((l: any) => ({
        clientSku: l.clientSku ?? null, productLabel: l.productLabel ?? null, hsn: l.hsn ?? null, packSizeGrams: l.packSizeGrams ?? null,
        units: Number(l.dispatchedUnits) || 0, unitSellPrice: l.unitSellPrice ?? null, gstRate: l.gstRate ?? null,
      })),
    }
    invoiceDate = challan.dispatchedAt ?? null
  }
  const invoiceNo = cand.invoiceNo
  if (!invoiceNo) return { ok: false, error: 'invoice_no_missing' }
  const checks = checkLines(dn.lines, cand)
  if (checks.some(c => !c.challanLine)) return { ok: false, error: 'line_not_on_invoice' }
  if (checks.some(c => !c.challanLine!.hsn)) return { ok: false, error: 'hsn_missing' }
  const shape = taxShape(dn.taxRows ?? [])
  if (typeof shape === 'string') return { ok: false, error: shape }

  const org = await Organization.findOne({ slug: orgId }).select('company').lean() as any
  const co = org?.company ?? {}
  if (!co.legalName || !co.gstin || !co.billingAddress) return { ok: false, error: 'company_profile_incomplete' }

  // Totals are THEIR totals (D6). Line tax is their per-head total allocated across lines so the columns foot.
  const sum = (k: string) => r2((dn.taxRows ?? []).filter((t: any) => t.kind === k).reduce((s: number, t: any) => s + t.amount, 0))
  const totals = { taxable: dn.taxable, cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), total: dn.total }
  const taxables = dn.lines.map((l: any) => l.amount)
  const per = { cgst: allocateTax(taxables, totals.cgst), sgst: allocateTax(taxables, totals.sgst), igst: allocateTax(taxables, totals.igst) }
  const lines = dn.lines.map((l: any, i: number) => {
    const cl = checks[i].challanLine!
    return {
      clientSku: cl.clientSku, productLabel: cl.productLabel ?? l.description, hsn: cl.hsn,
      units: l.units, rate: l.rate, gstRate: shape.gstRate, taxable: l.amount,
      cgst: per.cgst[i], sgst: per.sgst[i], igst: per.igst[i], invoiceRate: cl.unitSellPrice,
    }
  })

  // D7: resolve each applied bill to our challan, so slice 4 can net AR on the right invoice.
  const appliedBills = await Promise.all((dn.appliedBills ?? []).map(async (b: any) => {
    const keys = invoiceNoKeys(b.invoiceNo)
    const hits = await Challan.find({ orgId, clientGstin: row.clientGstin, externalInvoiceNo: { $nin: [null, ''] } }).select('externalInvoiceNo').lean() as any[]
    const hit = hits.filter(h => [...invoiceNoKeys(h.externalInvoiceNo)].some(k => keys.has(k)))
    return { ...b, challanId: hit.length === 1 ? hit[0]._id : null }
  }))

  // Lock, THEN number. A second confirmer (or a double click) loses the lock and burns nothing.
  const locked = await CreditNote.findOneAndUpdate(
    { _id: id, orgId, status: 'awaiting_confirmation', $or: [{ confirmingAt: null }, { confirmingAt: { $lt: new Date(now.getTime() - LOCK_MS) } }] },
    { $set: { confirmingAt: now } },
  )
  if (!locked) return { ok: false, error: 'not_awaiting' }

  // D19: their registered address — stored once from the debit note, then whatever a human has corrected it to.
  // Only the lock winner writes, and both writes are idempotent (upsert, then fill-if-blank).
  const clientGstin = row.clientGstin
  await ClientTerms.updateOne({ orgId, clientGstin }, { $setOnInsert: { clientName: dn.issuer?.name ?? row.clientName, createdBy: actor.uid } }, { upsert: true })
    .catch((e: any) => { if (e?.code !== 11000) throw e })   // a concurrent route upsert created it first — fine
  if (dn.issuer?.address) await ClientTerms.updateOne({ orgId, clientGstin, $or: [{ address: { $exists: false } }, { address: null }, { address: '' }] }, { $set: { address: dn.issuer.address } })
  const terms = await ClientTerms.findOne({ orgId, clientGstin }).select('address').lean() as any

  const creditNoteNo = await assignCreditNoteNo(orgId, now)
  await CreditNote.updateOne({ _id: id, confirmingAt: now }, {
    $set: {
      status: 'confirmed', creditNoteNo, creditNoteDate: now,
      challanId: t.kind === 'challan' ? cand.challanId : null,
      importedInvoiceId: t.kind === 'imported' ? cand.challanId : null,
      invoiceNo, invoiceDate, suggestedBy,
      seller: { legalName: co.legalName, gstin: co.gstin, address: co.billingAddress },
      party: { name: dn.issuer?.name ?? row.clientName, gstin: row.clientGstin, address: terms?.address ?? null },
      gstMode: shape.mode, lines, totals,
      'debitNote.appliedBills': appliedBills,
      confirmedBy: actor.uid, confirmedByName: actor.name, confirmedAt: now, confirmingAt: null,
    },
  })
  // Slice 4: book the AR credit now — cash reality doesn't wait for the CA. Best-effort: the credit note is
  // already issued and must stay issued; the daily sweep re-runs this idempotently if it fails here.
  try { await upsertReceivableForCreditNote(orgId, await CreditNote.findById(id).lean()) }
  catch (err) { console.error('[credit-note] AR booking failed — sweep will retry', { orgId, id }, err) }
  return { ok: true, creditNoteNo }
}
