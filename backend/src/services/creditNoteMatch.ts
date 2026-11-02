import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import GrnReceipt from '../models/GrnReceipt'
import ImportedInvoice from '../models/ImportedInvoice'
import { attributedDispatchLines } from './dispatchAttribution'
import { invoiceNoKeys, looseInvoiceKey, normInvoiceNo } from './grnParse'
import { isPlaceholderInvoiceNo } from './invoiceAttribution'

// Which of OUR invoices a debit note is about (spec §2, D21, D23). Suggests; never decides — a human confirms
// every credit note. Ranking: the invoice number printed on the note (rare) → the PO's dispatches, narrowed by
// per-line rate (our ex-GST price equals their rate, and prices change often, so the rate fingerprints the
// invoice) → nothing, and the confirmer picks.

export interface CandidateLine {
  clientSku: string | null; productLabel: string | null; hsn: string | null
  packSizeGrams: number | null; units: number; unitSellPrice: number | null; gstRate: number | null
}
export interface Candidate {
  // 'imported' ⇒ an invoice made outside MFlow (the old invoice sheet, ImportedInvoice): `challanId` then holds the
  // ImportedInvoice id, and its lines are built from the debit note's SKUs (the sheet keeps totals, not lines).
  kind: 'challan' | 'imported'
  challanId: string
  invoiceNo: string | null          // externalInvoiceNo; null when blank or a placeholder — cannot be confirmed (D23)
  invoiceDate: string | null        // dispatchedAt
  poNumbers: string[]
  via: ('invoice_no' | 'po_no' | 'manual')[]
  lines: CandidateLine[]
}
export interface DnLineLite { description: string; packSizeGrams: number | null; clientSku: string | null; units: number; rate: number }
export interface LineCheck {
  dnIndex: number
  challanLine: CandidateLine | null // null ⇒ this SKU isn't on that invoice
  rateOk: boolean | null            // D21: |their rate − our unitSellPrice| ≤ RATE_TOL; null when we have no price
  unitsOk: boolean | null           // their units ≤ what that invoice shipped
}

// Their print truncates (23.8095 on one note, 23.80952 on the next) — half a paisa per unit absorbs that and
// nothing else: a real price change on the 400g pack was ₹5.
export const RATE_TOL = 0.005

// Pure: find the invoice line a debit-note line credits. By clientSku when intake resolved one, else by pack
// size; among several same-size lines (two batches on one invoice) prefer the one whose price matches.
export function matchLine(dn: DnLineLite, lines: CandidateLine[]): CandidateLine | null {
  const hits = dn.clientSku ? lines.filter(l => l.clientSku === dn.clientSku)
    : dn.packSizeGrams ? lines.filter(l => l.packSizeGrams === dn.packSizeGrams) : []
  return hits.find(l => l.unitSellPrice != null && Math.abs(l.unitSellPrice - dn.rate) <= RATE_TOL) ?? hits[0] ?? null
}

export function checkLines(dnLines: DnLineLite[], cand: Candidate): LineCheck[] {
  return dnLines.map((dn, dnIndex) => {
    const challanLine = matchLine(dn, cand.lines)
    if (!challanLine) return { dnIndex, challanLine: null, rateOk: null, unitsOk: null }
    // A sheet invoice has no lines of its own: nothing to check the rate or units against.
    if (cand.kind === 'imported') return { dnIndex, challanLine, rateOk: null, unitsOk: null }
    // Units on that invoice for the same SKU across all its lines (two batches of one SKU are two lines).
    const shipped = cand.lines.filter(l => l.clientSku === challanLine.clientSku).reduce((s, l) => s + l.units, 0)
    return {
      dnIndex, challanLine,
      rateOk: challanLine.unitSellPrice == null ? null : Math.abs(challanLine.unitSellPrice - dn.rate) <= RATE_TOL,
      unitsOk: dn.units <= shipped,
    }
  })
}

export type SuggestedBy = 'invoice_no' | 'po_no' | null
// Pure: pick the best guess, or none. An invoice-number hit wins outright. Among the PO's dispatches, prefer
// the one where every line is found AND every price matches; a sole dispatch with every line found is still
// suggested (its rate mismatch is shown loudly, D21). Two equally good dispatches ⇒ no suggestion.
export function rankCandidates(claimedInvoiceNo: string | null, dnLines: DnLineLite[], cands: Candidate[]): { challanId: string | null; suggestedBy: SuggestedBy } {
  // claimedInvoiceNo is rarely printed; a sheet invoice is usually found by the bill the client set the note off
  // against — either way an invoice-number hit is the strongest evidence there is.
  const byInvoice = cands.filter(c => c.via.includes('invoice_no'))
  if (byInvoice.length === 1) return { challanId: byInvoice[0].challanId, suggestedBy: 'invoice_no' }
  const byPo = cands.filter(c => c.via.includes('po_no'))
  const scored = byPo.map(c => {
    const checks = checkLines(dnLines, c)
    return { c, allFound: checks.every(k => k.challanLine), allRates: checks.every(k => k.rateOk === true), allUnits: checks.every(k => k.unitsOk !== false) }
  }).filter(s => s.allFound)
  const perfect = scored.filter(s => s.allRates && s.allUnits)
  if (perfect.length === 1) return { challanId: perfect[0].c.challanId, suggestedBy: 'po_no' }
  if (perfect.length === 0 && scored.length === 1) return { challanId: scored[0].c.challanId, suggestedBy: 'po_no' }
  return { challanId: null, suggestedBy: null }
}

const realInvoiceNo = (s: string | null | undefined) => (s && !isPlaceholderInvoiceNo(s) ? s : null)
const toCandidate = (c: any, via: Candidate['via'], onlyLines?: (l: any) => boolean): Candidate => ({
  kind: 'challan',
  challanId: String(c._id),
  invoiceNo: realInvoiceNo(c.externalInvoiceNo),
  invoiceDate: c.dispatchedAt ? new Date(c.dispatchedAt).toISOString() : null,
  poNumbers: c.poNumbers ?? [],
  via,
  lines: ((c.lines ?? []) as any[]).filter(l => !onlyLines || onlyLines(l)).map(l => ({
    clientSku: l.clientSku ?? null, productLabel: l.productLabel ?? null, hsn: l.hsn ?? null,
    packSizeGrams: l.packSizeGrams ?? null, units: Number(l.dispatchedUnits) || 0,
    unitSellPrice: l.unitSellPrice ?? null, gstRate: l.gstRate ?? null,
  })),
})

// The lines a credit note against a SHEET invoice cites. The sheet kept only totals, so identity comes from the
// debit note's own SKUs: label from the SKU master, HSN from the latest MFlow dispatch of that SKU to this client
// (the master holds no HSN). A SKU with neither is left out, so the confirm refuses it rather than inventing one.
export async function sheetInvoiceLines(orgId: string, clientGstin: string, dnLines: DnLineLite[]): Promise<CandidateLine[]> {
  const maps = await ClientSkuMapping.find({ orgId, clientGstin }).select('clientSku productLabel packSizeGrams gstRate').lean() as any[]
  const out: CandidateLine[] = []
  for (const dn of dnLines) {
    const m = dn.clientSku ? maps.find(x => x.clientSku === dn.clientSku)
      : dn.packSizeGrams ? (maps.filter(x => x.packSizeGrams === dn.packSizeGrams).length === 1 ? maps.find(x => x.packSizeGrams === dn.packSizeGrams) : null) : null
    if (!m || out.some(l => l.clientSku === m.clientSku)) continue
    const last = await Challan.findOne({ orgId, clientGstin, status: { $in: DISPATCHED_STATUSES }, lines: { $elemMatch: { clientSku: m.clientSku, hsn: { $nin: [null, ''] } } } })
      .sort({ dispatchedAt: -1 }).select('lines.clientSku lines.hsn').lean() as any
    const hsn = (last?.lines ?? []).find((l: any) => l.clientSku === m.clientSku && l.hsn)?.hsn ?? null
    out.push({ clientSku: m.clientSku, productLabel: m.productLabel ?? null, hsn, packSizeGrams: m.packSizeGrams ?? null, units: 0, unitSellPrice: null, gstRate: m.gstRate ?? null })
  }
  return out
}

const toImported = (i: any, via: Candidate['via'], lines: CandidateLine[]): Candidate => ({
  kind: 'imported', challanId: String(i._id), invoiceNo: i.sheetInvoiceNo || i.invoiceNo,
  invoiceDate: i.invoiceDate ? new Date(`${i.invoiceDate}T00:00:00+05:30`).toISOString() : null,
  poNumbers: i.poNumber ? [i.poNumber] : [], via, lines,
})

// Sheet invoices (made outside MFlow) a debit note may be about: by the invoice numbers it names — printed, or the
// bill the client set it off against — else by its PO.
async function importedCandidates(orgId: string, clientGstin: string, poNo: string | null, invoiceNos: string[], dnLines: DnLineLite[]): Promise<Candidate[]> {
  const keys = [...new Set(invoiceNos.filter(Boolean).map(n => looseInvoiceKey(n)))]
  const or: any[] = []
  if (keys.length) or.push({ looseKey: { $in: keys } })
  if (poNo) or.push({ poNumber: poNo })
  if (!or.length) return []
  const docs = await ImportedInvoice.find({ orgId, clientGstin, removedAt: null, $or: or }).sort({ invoiceDate: 1 }).lean() as any[]
  if (!docs.length) return []
  const lines = await sheetInvoiceLines(orgId, clientGstin, dnLines)
  return docs.map(d => toImported(d, [
    ...(keys.includes(d.looseKey) ? ['invoice_no' as const] : []),
    ...(poNo && d.poNumber === poNo ? ['po_no' as const] : []),
  ], lines))
}

export async function importedCandidate(orgId: string, clientGstin: string, id: string, dnLines: DnLineLite[]): Promise<Candidate | null> {
  const d = await ImportedInvoice.findOne({ _id: id, orgId, clientGstin, removedAt: null }).lean() as any
  return d ? toImported(d, ['manual'], await sheetInvoiceLines(orgId, clientGstin, dnLines)) : null
}

// Candidates for one debit note: dispatches whose invoice number is the one printed on it, plus the PO's
// dispatches for this client, plus sheet invoices found the same two ways. A challan found both ways carries both
// `via`s. `sheet` passes what finding a sheet invoice needs (the debit note's bills and lines); omit it for
// dispatches only.
export async function findCandidates(orgId: string, clientGstin: string, poNo: string | null, claimedInvoiceNo: string | null,
  sheet?: { billInvoiceNos: string[]; dnLines: DnLineLite[] }): Promise<Candidate[]> {
  const out = new Map<string, Candidate>()
  if (claimedInvoiceNo) {
    const want = normInvoiceNo(claimedInvoiceNo)
    const docs = await Challan.find({ orgId, clientGstin, status: { $in: DISPATCHED_STATUSES }, externalInvoiceNo: { $nin: [null, ''] } })
      .select('externalInvoiceNo dispatchedAt poNumbers lines').lean() as any[]
    for (const d of docs) if (invoiceNoKeys(d.externalInvoiceNo).has(want)) out.set(String(d._id), toCandidate(d, ['invoice_no']))
  }
  if (poNo) {
    // Only the lines that belong to this PO (a challan can carry several POs) — same attribution reconciliation uses.
    const attributed = await attributedDispatchLines(orgId, poNo)
    const ids = [...new Set(attributed.map(l => l.challanId))]
    if (ids.length) {
      const docs = await Challan.find({ orgId, clientGstin, _id: { $in: ids } }).select('externalInvoiceNo dispatchedAt poNumbers lines').sort({ dispatchedAt: 1 }).lean() as any[]
      for (const d of docs) {
        const prior = out.get(String(d._id))
        if (prior) { prior.via.push('po_no'); continue }
        const poOnly = (d.poNumbers ?? []).length > 1 ? (l: any) => attributed.some(a => a.challanId === String(d._id) && a.clientSku === l.clientSku) : undefined
        out.set(String(d._id), toCandidate(d, ['po_no'], poOnly))
      }
    }
  }
  const dispatches = [...out.values()]
  if (!sheet) return dispatches
  // A sheet invoice whose number is also an MFlow dispatch's is the same invoice — the dispatch wins.
  const have = new Set(dispatches.map(c => c.invoiceNo && looseInvoiceKey(c.invoiceNo)).filter(Boolean))
  const imported = (await importedCandidates(orgId, clientGstin, poNo, [claimedInvoiceNo ?? '', ...sheet.billInvoiceNos], sheet.dnLines))
    .filter(c => !have.has(looseInvoiceKey(c.invoiceNo)))
  return [...dispatches, ...imported]
}

// "Change invoice": every recent dispatch to this client with a real invoice number, newest first.
export async function manualCandidates(orgId: string, clientGstin: string, sinceDays = 365, dnLines: DnLineLite[] = []): Promise<Candidate[]> {
  const since = new Date(Date.now() - sinceDays * 86_400_000)
  const docs = await Challan.find({ orgId, clientGstin, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: { $gte: since } })
    .select('externalInvoiceNo dispatchedAt poNumbers lines').sort({ dispatchedAt: -1 }).limit(300).lean() as any[]
  const dispatches = docs.map(d => toCandidate(d, ['manual'])).filter(c => c.invoiceNo)
  // …and the sheet invoices of the same period, newest first, after the dispatches.
  const sinceDay = since.toISOString().slice(0, 10)
  const sheet = await ImportedInvoice.find({ orgId, clientGstin, removedAt: null, invoiceDate: { $gte: sinceDay } }).sort({ invoiceDate: -1 }).limit(300).lean() as any[]
  if (!sheet.length) return dispatches
  const have = new Set(dispatches.map(c => looseInvoiceKey(c.invoiceNo)))
  const lines = await sheetInvoiceLines(orgId, clientGstin, dnLines)
  return [...dispatches, ...sheet.filter(d => !have.has(d.looseKey)).map(d => toImported(d, ['manual'], lines))]
}

// Our own view of the gap on this PO (D8 sanity check): per SKU, dispatched − accepted, where accepted =
// received − damaged − rejected across every GRN copy filed for the PO. null when no GRN has been filed —
// "we don't know", which is different from "no shortage".
export async function poShortage(orgId: string, clientGstin: string, poNo: string | null): Promise<Record<string, { dispatched: number; accepted: number; short: number }> | null> {
  if (!poNo) return null
  const receipt = await GrnReceipt.findOne({ orgId, poNumber: poNo, clientGstin }).lean() as any
  if (!receipt?.grns?.length) return null
  const out: Record<string, { dispatched: number; accepted: number; short: number }> = {}
  for (const l of await attributedDispatchLines(orgId, poNo)) {
    const r = (out[l.clientSku] ??= { dispatched: 0, accepted: 0, short: 0 })
    r.dispatched += l.dispatchedUnits
  }
  for (const g of receipt.grns) for (const l of g.parsedLines ?? []) {
    const r = (out[l.clientSku] ??= { dispatched: 0, accepted: 0, short: 0 })
    r.accepted += (Number(l.receivedQty) || 0) - (Number(l.damagedQty) || 0) - (Number(l.rejectedQty) || 0)
  }
  for (const r of Object.values(out)) r.short = r.dispatched - r.accepted
  return out
}
