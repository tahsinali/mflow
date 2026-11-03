import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import ImportedInvoice from '../models/ImportedInvoice'
import AccountEntry from '../models/AccountEntry'
import { dueFrom } from './accountEntries'
import { looseInvoiceKey, normInvoiceNo } from './grnParse'
import { poNumbersMatch } from './grnMatch'

// A dispatch MFlow records from a client's GRN (GRNDISP-*) is dated by the INVOICE it ships under — the day the goods
// left — not the day the GRN reached MFlow, which lags by days or weeks and put September sales into October's MIS
// (user, 2026-11-03). Where the invoice date comes from, best first:
//   1. the invoice sheet's row for the dispatch's invoice number (same client, PO agreeing) — our own document;
//   2. the invoice date the client's GRN printed for that number;
//   3. for a dispatch still on its placeholder number, the GRN that recorded it (`hintHash`): the sheet row for the
//      invoice number it printed, else the invoice date it printed.
// No date found ⇒ the dispatch keeps the GRN date it was given.

const noPrefix = (p: string) => p.replace(/^PO-?/i, '')
const samePo = (a: string, b: string) => poNumbersMatch(a, b) || poNumbersMatch(noPrefix(a), b) || poNumbersMatch(a, noPrefix(b))
const poAgrees = (pos: string[], po: string | null | undefined) => !po || !pos.length || pos.some(p => samePo(p, po))
// Same rule as invoiceAttribution.isPlaceholderInvoiceNo — inlined, as invoiceAttribution imports this module.
const isPlaceholderInvoiceNo = (s: string | null | undefined) => { const t = String(s ?? '').trim(); return !t || /^GRNDISP-/i.test(t) }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const earliest = (ds: (string | null | undefined)[]) => (ds.filter(d => d && DAY.test(d)) as string[]).sort()[0] ?? null

async function sheetDate(orgId: string, gstin: string, invoiceNo: string, pos: string[]): Promise<string | null> {
  const imps = await ImportedInvoice.find({ orgId, clientGstin: gstin, looseKey: looseInvoiceKey(invoiceNo), removedAt: null })
    .select('invoiceDate poNumber').lean() as any[]
  return earliest(imps.filter(i => poAgrees(pos, i.poNumber)).map(i => i.invoiceDate))
}

async function grnPrintedDate(orgId: string, gstin: string, invoiceNo: string, pos: string[]): Promise<string | null> {
  const key = normInvoiceNo(invoiceNo)
  const docs = await GrnDocument.find({ orgId, clientGstin: gstin, 'lines.invoiceKey': key, removedAt: null })
    .select('poNumber parsedPoNumber lines.invoiceKey lines.invoiceDate').lean() as any[]
  return earliest(docs.filter(d => poAgrees(pos, d.poNumber ?? d.parsedPoNumber))
    .flatMap(d => (d.lines ?? []).filter((l: any) => l.invoiceKey === key).map((l: any) => l.invoiceDate)))
}

export async function invoiceDateForGrnDispatch(orgId: string, c: any, hintHash?: string | null): Promise<string | null> {
  const pos: string[] = c.poNumbers ?? []
  if (!isPlaceholderInvoiceNo(c.externalInvoiceNo)) {
    return await sheetDate(orgId, c.clientGstin, c.externalInvoiceNo, pos) ?? await grnPrintedDate(orgId, c.clientGstin, c.externalInvoiceNo, pos)
  }
  // Placeholder number: the GRN that recorded it — the hint, else the GRN pinned to it.
  let hash = hintHash ?? null
  if (!hash && pos.length) {
    const gr = await GrnReceipt.findOne({ orgId, poNumber: pos[0], clientGstin: c.clientGstin, 'grns.challanIds': c._id }).select('grns.fileHash grns.challanIds').lean() as any
    hash = (gr?.grns ?? []).find((g: any) => (g.challanIds ?? []).some((id: any) => String(id) === String(c._id)))?.fileHash ?? null
  }
  // …or a GRN a person attached it to on B2B Billing (GrnDocument.challanIds).
  if (!hash) hash = ((await GrnDocument.findOne({ orgId, challanIds: c._id }).select('fileHash').lean()) as any)?.fileHash ?? null
  // …or, last, the PO's GRNs when they all name ONE invoice (a delivery recorded as two dispatches, the second never
  // pinned). Several invoices on the PO ⇒ ambiguous ⇒ no date.
  if (!hash && pos.length) {
    const docs = await GrnDocument.find({ orgId, clientGstin: c.clientGstin, removedAt: null, $or: [{ poNumber: { $in: pos } }, { parsedPoNumber: { $in: pos } }] })
      .select('fileHash lines.invoiceKey').lean() as any[]
    const keys = new Set(docs.flatMap(d => ((d.lines ?? []) as any[]).map(l => l.invoiceKey).filter(Boolean)))
    if (keys.size === 1) hash = docs[0].fileHash
  }
  if (!hash) return null
  const doc = await GrnDocument.findOne({ orgId, fileHash: hash }).select('lines.invoiceNo lines.invoiceDate').lean() as any
  const nos = [...new Set(((doc?.lines ?? []) as any[]).map(l => l.invoiceNo).filter(Boolean))] as string[]
  for (const n of nos) { const d = await sheetDate(orgId, c.clientGstin, n, pos); if (d) return d }
  return earliest(((doc?.lines ?? []) as any[]).map(l => l.invoiceDate))
}

// Re-date one GRN-recorded dispatch to its invoice date, and its receivable with it (issued that day, due + terms).
// Only GRNDISP-* dispatches; a dispatch someone keyed in keeps the date they gave it. Returns the change, or null.
export async function redateGrnDispatch(orgId: string, challanId: unknown, hintHash?: string | null): Promise<{ from: Date; to: Date } | null> {
  const c = await Challan.findOne({ _id: challanId, orgId }).select('challanNo externalInvoiceNo clientGstin poNumbers dispatchedAt').lean() as any
  if (!c || !/^GRNDISP-/.test(c.challanNo ?? '')) return null
  const day = await invoiceDateForGrnDispatch(orgId, c, hintHash)
  if (!day) return null
  const to = new Date(`${day}T12:00:00+05:30`)
  if (c.dispatchedAt && Math.abs(+new Date(c.dispatchedAt) - +to) < 12 * 3600e3) return null   // already that day
  const r = await Challan.updateOne({ _id: c._id, orgId, dispatchedAt: c.dispatchedAt ?? null }, { $set: { dispatchedAt: to } })
  if (!r.modifiedCount) return null
  const ar = await AccountEntry.findOne({ orgId, 'source.kind': 'challan', 'source.id': c._id }).select('termsDays').lean() as any
  if (ar) await AccountEntry.updateOne({ _id: ar._id }, { $set: { issuedAt: to, dueDate: dueFrom(to, Number(ar.termsDays) || 0) } })
  return { from: c.dispatchedAt, to }
}

// After a sheet import: GRN-recorded dispatches carrying any of these invoice numbers take the sheet's date.
export async function redateGrnDispatchesForInvoices(orgId: string, rows: { clientGstin: string; invoiceNo: string }[]): Promise<number> {
  const keys = new Set(rows.map(r => `${r.clientGstin}|${looseInvoiceKey(r.invoiceNo)}`))
  if (!keys.size) return 0
  const chs = await Challan.find({ orgId, challanNo: /^GRNDISP-/, clientGstin: { $in: [...new Set(rows.map(r => r.clientGstin))] } })
    .select('_id clientGstin externalInvoiceNo').lean() as any[]
  let n = 0
  for (const c of chs) {
    if (isPlaceholderInvoiceNo(c.externalInvoiceNo) || !keys.has(`${c.clientGstin}|${looseInvoiceKey(c.externalInvoiceNo)}`)) continue
    if (await redateGrnDispatch(orgId, c._id)) n++
  }
  return n
}
