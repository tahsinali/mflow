import CreditNote from '../models/CreditNote'
import { looseInvoiceKey } from './grnParse'
import type { RegisterRow } from './billingRegister'

// Debit notes received and credit notes issued, per B2B Billing row — so a GRN shortfall can be followed through
// to the client's debit note and our credit note without leaving the register. A note joins a row by what it names:
// the dispatch it was confirmed against (challanId), else an invoice number (ours on the credit note, or the bill the
// client set it off against), within the same client. A debit note naming no invoice of ours falls back to its PO,
// which can put it on every dispatch of that PO — marked `via: 'po'` so the page can say so.

export type NoteStatus = 'parked' | 'awaiting_confirmation' | 'confirmed' | 'exported' | 'rejected'
export interface RowNote {
  id: string; status: NoteStatus; via: 'invoice' | 'po'
  debitNoteNo: string | null; debitNoteDate: string | null; amount: number | null
  creditNoteNo: string | null; creditNoteDate: string | null
}
// The row's headline: the furthest any of its notes has got. 'dismissed' = the only notes it has were rejected.
export type NoteState = 'credit_note' | 'awaiting' | 'parked' | 'dismissed' | 'none'

const day = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null)
const upper = (s: string | null | undefined) => String(s ?? '').trim().toUpperCase()

export function noteState(notes: RowNote[]): NoteState {
  if (notes.some(n => n.status === 'confirmed' || n.status === 'exported')) return 'credit_note'
  if (notes.some(n => n.status === 'awaiting_confirmation')) return 'awaiting'
  if (notes.some(n => n.status === 'parked')) return 'parked'
  return notes.length ? 'dismissed' : 'none'
}

export async function attachNotes(orgId: string, rows: RegisterRow[]): Promise<void> {
  const out = rows as (RegisterRow & { notes?: RowNote[]; noteState?: NoteState })[]
  for (const r of out) { r.notes = []; r.noteState = 'none' }
  if (!rows.length) return
  const gstins = [...new Set(rows.map(r => r.clientGstin).filter(Boolean))]
  // A non-GST (promotion) note answers no GRN shortfall, so it must not read as one here; it reaches the row's payment instead.
  const cns = await CreditNote.find({ orgId, kind: { $ne: 'non_gst' }, $or: [{ clientGstin: { $in: gstins } }, { clientGstin: null }] })
    .select('clientGstin status challanId invoiceNo creditNoteNo creditNoteDate debitNote.number debitNote.date debitNote.total debitNote.poNo debitNote.claimedInvoiceNo debitNote.appliedBills')
    .lean() as any[]
  if (!cns.length) return

  const byChallan = new Map<string, typeof out[number]>()
  const byInvoice = new Map<string, typeof out>()     // `${gstin}|${looseKey}` → rows
  const byPo = new Map<string, typeof out>()          // `${gstin}|${PO}` → rows
  const push = (m: Map<string, typeof out>, k: string, r: typeof out[number]) => { const a = m.get(k) ?? []; if (!a.includes(r)) a.push(r); m.set(k, a) }
  for (const r of out) {
    for (const id of r.challanIds) byChallan.set(id, r)
    for (const n of [r.invoiceNo, ...r.importedInvoices.map(i => i.invoiceNo)]) if (n) push(byInvoice, `${r.clientGstin}|${looseInvoiceKey(n)}`, r)
    for (const p of r.poNumbers) push(byPo, `${r.clientGstin}|${upper(p)}`, r)
  }
  const anyGstin = (m: Map<string, typeof out>, suffix: string) => [...m.entries()].filter(([k]) => k.endsWith(`|${suffix}`)).flatMap(([, v]) => v)

  for (const c of cns) {
    const dn = c.debitNote ?? {}
    const note = (via: 'invoice' | 'po'): RowNote => ({
      id: String(c._id), status: c.status, via,
      debitNoteNo: dn.number ?? null, debitNoteDate: day(dn.date), amount: dn.total ?? null,
      creditNoteNo: c.creditNoteNo ?? null, creditNoteDate: day(c.creditNoteDate),
    })
    const hits = new Set<typeof out[number]>()
    if (c.challanId && byChallan.has(String(c.challanId))) hits.add(byChallan.get(String(c.challanId))!)
    const invoiceNos = [c.invoiceNo, dn.claimedInvoiceNo, ...(dn.appliedBills ?? []).map((b: any) => b.invoiceNo)].filter(Boolean)
    for (const b of dn.appliedBills ?? []) if (b.challanId && byChallan.has(String(b.challanId))) hits.add(byChallan.get(String(b.challanId))!)
    for (const n of invoiceNos) {
      const k = looseInvoiceKey(n)
      for (const r of c.clientGstin ? byInvoice.get(`${c.clientGstin}|${k}`) ?? [] : anyGstin(byInvoice, k)) hits.add(r)
    }
    if (hits.size) { for (const r of hits) r.notes!.push(note('invoice')); continue }
    if (!dn.poNo) continue
    const po = upper(dn.poNo)
    for (const r of c.clientGstin ? byPo.get(`${c.clientGstin}|${po}`) ?? [] : anyGstin(byPo, po)) r.notes!.push(note('po'))
  }
  for (const r of out) r.noteState = noteState(r.notes!)
}
