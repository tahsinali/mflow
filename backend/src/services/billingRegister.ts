import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import ClientTerms from '../models/ClientTerms'
import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import { lineValue } from './grnReconcile'
import { invoiceNoKeys, normInvoiceNo, looseInvoiceKey } from './grnParse'
import { poNumbersMatch } from './grnMatch'
import { candidateChallans, isPlaceholderInvoiceNo, allocateReceived } from './invoiceAttribution'
import { aliasGrnSku, loadSkuAliasIndex } from './skuAliases'
import Invoice from '../models/Invoice'
import ImportedInvoice from '../models/ImportedInvoice'

// B2B Billing register — the GRN is the source of truth (spec 2026-10-08-b2b-billing-grn-source-of-truth.md,
// superseding the challan-first rows of 2026-09-15).
//
// One row per invoice (client GSTIN + invoice number). Rows come from two places, merged:
//   - GrnDocument lines grouped by the invoice they receipt — valued off the GRN itself (qty × rate × GST). The row
//     is dated by the invoice; a GRN date is the last resort (step 6). A missing PO or dispatch never hides one.
//   - Dispatched challans — the invoice value, and the "awaiting GRN" chasing list when no GRN has arrived.
// A challan joins a GRN group when its invoice number field answers to the group's invoice key, or when the
// GRN's GrnReceipt upload was pinned to it (qty-fit / manual pin — how placeholder-numbered dispatches join).
// Invoices made outside MFlow (ImportedInvoice, the old Google Sheet) join the same way as a dispatch, on the invoice
// number — compared loosely (MS001233 ≡ MS1233 ≡ MS1233_F) and only within one client (spec 2026-10-18-imported-
// invoices-from-sheet.md). They carry an invoice value but no dispatch.
// Periods are IST calendar days, half-open [from, to). Everything is GST-inclusive.

export type RowStatus = 'received' | 'short' | 'excess' | 'awaiting' | 'no_dispatch' | 'no_po'

export interface RegisterRow {
  rowId: string
  date: string | null                 // YYYY-MM-DD — the period this row belongs to
  dateSource: 'invoice' | 'grn' | 'dispatch'   // which date put this row in the period
  invoiceNo: string | null            // null ⇒ placeholder dispatch with no number yet, or a GRN line naming none
  invoiceNoSource: 'dispatch' | 'grn' | 'credit_note' | 'sheet'   // 'sheet' ⇒ an invoice made outside MFlow (ImportedInvoice)
  poNumbers: string[]
  clientGstin: string
  clientName: string | null
  customer: string
  channel: string | null
  // Whole-PO ordered value of the PO(s) behind this invoice, GST-inclusive, at the PO's own prices. Deliberately NOT
  // scoped to what this invoice shipped (Tahsin, 2026-10-14): a PO shipped in 3 invoices shows its full value on all 3
  // rows, so summing the column over-counts — totals must dedupe by `orderedPos`. null ⇒ no PO found in MFlow.
  orderedValue: number | null
  orderedPos: { poNumber: string; value: number }[]   // the per-PO parts orderedValue sums (canonical MFlow PO numbers)
  invoiceValue: number | null         // null ⇒ no dispatch recorded
  grnValue: number | null             // null ⇒ no GRN yet
  grnUnits: number | null             // units the GRN lines acknowledge; ÷ the PO's ordered units = this row's Fill %
  variance: number | null
  status: RowStatus
  unpricedLines: number               // GRN lines with no rate on the GRN or the PO (counted as ₹0)
  amountMismatch: boolean             // a line's computed value disagrees with its printed total (parser misread)
  challanIds: string[]
  invoiceIds: string[]                // MS tax invoices issued for those challans — what the Invoice ₹ link opens
  importedInvoiceIds: string[]        // invoices made outside MFlow (the old sheet) on this row
  dispatchDate: string | null         // YYYY-MM-DD — the MFlow dispatch, else the sheet invoice's dispatch date
  dispatchDateAssumed: boolean        // true ⇒ the sheet gave no dispatch date, so it's the invoice date
  // When MFlow raised the invoice (= the dispatch), for dispatches from 1 Nov 2026 (owner 2026-11-18). null before
  // that, for back-dated ones (a date with no time), and for anything MFlow didn't dispatch. correctedAt: last fix.
  dispatchTime: string | null
  correctedAt: string | null
  dispatchInMflow: boolean            // false ⇒ goods shipped (GRN / sheet invoice) but MFlow has no dispatch record
  // A sheet invoice whose PO's GRNs were recorded as one lumped dispatch (GRNDISP-*) under ANOTHER of the PO's invoice
  // numbers: the goods are dispatched in MFlow, just not on this row. The invoice numbers that dispatch carries.
  dispatchedUnder: string[]
  grnDocs: { id: string; fileUrl: string | null; fileRemoved: boolean; grnNumber: string | null; value: number; source: string | null; uploadedAt: string | null }[]   // value: this GRN's lines on THIS row
  importedInvoices: { id: string; invoiceNo: string; total: number; source: 'sheet' | 'pdf'; fileUrl: string | null }[]
  matchedByQty: boolean
  // Present on GRN-only rows whose GRN is filed against an MFlow PO: lets a human pin it to a dispatch.
  pin: { grnReceiptId: string; fileHash: string; parsedInvoiceNos: string[]; candidates: Candidate[] } | null
}
export interface Candidate { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }

// One undated GRN, for attribution: its PO and the invoice rows on that PO (dispatches + sheet invoices of the same
// client) it could belong to. Attaching it to one dates it by that invoice; or the person types the date.
export interface InvoiceTarget { kind: 'challan' | 'imported'; ids: string[]; invoiceNo: string | null; date: string | null; value: number | null; hasGrn: boolean }
export interface UndatedGrn {
  grnDocId: string; fileHash: string; fileUrl: string | null; grnNumber: string | null; uploadedAt: string; source: string | null
  clientGstin: string; customer: string; channel: string | null; poNumber: string | null
  lines: number; units: number; value: number; invoiceNos: string[]; targets: InvoiceTarget[]
}

export interface UndatedLine {
  grnDocId: string; lineIdx: number; fileUrl: string | null; grnNumber: string | null; uploadedAt: string
  clientGstin: string; customer: string; channel: string | null
  invoiceNo: string | null; clientSku: string; qty: number; value: number | null
}

const r2 = (n: number) => Math.round(n * 100) / 100
const iso = (d: any) => (d ? new Date(d).toISOString() : null)
const istDay = (d: Date | string | number) => new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
const DAY = 24 * 3600 * 1000
// Dispatch times are shown from 1 Nov 2026 IST. A back-dated dispatch is stamped with its date only (UTC midnight,
// 05:30 IST) and carries no real time, so it shows none.
const TIMES_FROM = Date.parse('2026-11-01T00:00:00+05:30')
const timedDispatch = (d: any): string | null => {
  if (!d) return null
  const t = new Date(d)
  return t.getTime() >= TIMES_FROM && t.getTime() % DAY !== 0 ? t.toISOString() : null
}

const invoiceValueOf = (lines: any[], mode: 'intra' | 'inter') =>
  r2((lines ?? []).reduce((s, l) => s + lineValue(Number(l.dispatchedUnits) || 0, Number(l.unitSellPrice) || 0, Number(l.gstRate) || 0, mode), 0))

// A GRN line's ₹, or null when unpriced. A line received as 0 units is worth ₹0 whatever its rate — Hyperpure's
// Excel GRN lists every PO SKU and leaves the rate blank on the ones not delivered, which aren't 'unpriced'.
const valueOf = (l: any): number | null => l.value ?? (!(Number(l.qty) > 0) ? 0 : null)
interface GLine { docId: string; clientSku: string; qty: number; value: number | null; amountMismatch: boolean; date: string; dateSource: 'invoice' | 'grn' | 'dispatch' }
interface Group { key: string; gstin: string; invoiceKey: string | null; invoiceNo: string | null; lines: GLine[]; docs: Map<string, any>; challanId?: string }

// Tiny union-find over string node ids.
function unionFind() {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x)
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    parent.set(x, r)
    return r
  }
  return { find, union: (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb) } }
}

// Per-PO, period-INDEPENDENT totals for the page's PO group headers: "how much of this PO has been GRNed" can't be
// read off the window's rows when a PO's invoices span periods.
// fillRate: units the client's GRNs acknowledge ÷ units ordered — the Dispatcher's Fill % (units basis), so the two
// screens agree. null until a GRN is in: an unreceived PO has demand but nothing acknowledged, which isn't a 0% fill.
// dispatches: every dispatch of the PO in ANY period, oldest first — the page numbers a row "Dispatch 2 of 3" off it.
export interface PoTotals { ordered: number; grnToDate: number; fillRate: number | null; orderedUnits: number; receivedUnits: number | null; dispatches: { challanId: string; dispatchedAt: string }[] }

export async function buildBillingRegister(orgId: string, from: Date, to: Date): Promise<{ rows: RegisterRow[]; undated: UndatedLine[]; undatedGrns: UndatedGrn[]; poTotals: Record<string, PoTotals> }> {
  const fromDay = istDay(from), toDay = istDay(to)
  const inWindow = (d: string | null) => d != null && d >= fromDay && d < toDay
  const notTest = { isTest: { $ne: true } }
  const live = { removedAt: null }   // GRNs / sheet invoices a plant manager removed (duplicates) never count

  // Atlas M0 hands back documents slowly (~90 KB/s per connection, 2026-10-18), so every read asks only for the fields
  // used here, and reads that don't depend on each other run together.
  const challanSel = 'challanNo clientGstin clientName poNumbers externalInvoiceNo invoiceNoSource gstMode dispatchedAt amendedAt lines.clientSku lines.dispatchedUnits lines.unitSellPrice lines.gstRate lines.jobId'
  const importSel = 'invoiceNo looseKey clientGstin clientName invoiceDate dispatchDate dispatchDateSource poNumber total source fileUrl'
  const docSel = 'fileHash fileUrl fileRemovedAt source uploadedAt clientGstin clientName grnNumber grnDate parsedPoNumber poNumber challanIds importedInvoiceIds lines.invoiceDate lines.invoiceKey lines.invoiceNo lines.clientSku lines.qty lines.value lines.amountMismatch'
  const knownPosP = PoDraft.distinct('sourcePos.poNumber', { orgId })
  const aliasesP = loadSkuAliasIndex(orgId)
  const [terms, windowChallans, windowImports, datedDocs] = await Promise.all([
    ClientTerms.find({ orgId }).select('clientGstin clientName shortName channel').lean() as Promise<any[]>,
    Challan.find({ orgId, ...notTest, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: { $gte: from, $lt: to } }).select(challanSel).lean() as Promise<any[]>,
    // Invoices made outside MFlow, dated in the window (more join below by invoice number).
    ImportedInvoice.find({ orgId, ...notTest, ...live, invoiceDate: { $gte: fromDay, $lt: toDay } }).select(importSel).lean() as Promise<any[]>,
    GrnDocument.find({ orgId, ...notTest, ...live, $or: [
      { 'lines.invoiceDate': { $gte: fromDay, $lt: toDay } },
      { grnDate: { $gte: fromDay, $lt: toDay } },
    ] }).select(docSel).lean() as Promise<any[]>,
  ])
  const termsBy = new Map(terms.map(t => [String(t.clientGstin), t]))
  const customerOf = (gstin: string, name?: string | null) => termsBy.get(gstin)?.shortName || name || termsBy.get(gstin)?.clientName || gstin
  const channelOf = (gstin: string) => termsBy.get(gstin)?.channel ?? null

  // ---- 1. Load: window challans; GRN docs dated in the window or citing a window challan's invoice ----------
  const challans = new Map<string, any>(windowChallans.map(c => [String(c._id), c]))
  const keysOf = (c: any): Set<string> => isPlaceholderInvoiceNo(c.externalInvoiceNo) ? new Set() : invoiceNoKeys(c.externalInvoiceNo)

  // Loose join keys of a dispatch's invoice-number field, from each raw token (so a client suffix like _M is still
  // there to strip). Compared only within one client.
  const looseKeysOf = (field: string | null | undefined): Set<string> => {
    const out = new Set<string>()
    if (isPlaceholderInvoiceNo(field)) return out
    for (const t of [String(field ?? ''), ...String(field ?? '').split(/[\s,;|&]+|\.(?=\s|$)/)]) { const k = looseInvoiceKey(t); if (k && /\d/.test(k)) out.add(k) }
    return out
  }
  const imports = new Map<string, any>(windowImports.map(i => [String(i._id), i]))
  const unsuffixed = (n: string) => String(n).replace(/_[A-Za-z]{1,3}$/, '')

  const windowKeys = [...new Set([
    ...windowChallans.flatMap(c => [...keysOf(c)]),
    ...[...imports.values()].flatMap(i => [normInvoiceNo(i.invoiceNo), normInvoiceNo(unsuffixed(i.invoiceNo))]),
  ])]
  const windowIds = windowChallans.map(c => c._id)
  const windowIdSet = new Set(windowIds.map(String))
  const windowImportIds = [...imports.values()].map(i => i._id)
  const docs = new Map<string, any>()
  const addDocs = (xs: any[]) => { for (const d of xs) docs.set(String(d._id), d) }
  addDocs(datedDocs)
  // GRNs citing a window invoice / attached to one, alongside the receipts pinned to window dispatches; the GRNs those
  // receipts name are fetched after, only the ones not already in hand.
  const [pinnedToWindow, citingDocs] = await Promise.all([
    windowIds.length ? GrnReceipt.find({ orgId, 'grns.challanIds': { $in: windowIds } }).select('grns.fileHash grns.challanIds').lean() as Promise<any[]> : Promise.resolve([] as any[]),
    windowKeys.length || windowIds.length || windowImportIds.length
      ? GrnDocument.find({ orgId, ...notTest, ...live, $or: [
          { 'lines.invoiceKey': { $in: windowKeys } }, { challanIds: { $in: windowIds } }, { importedInvoiceIds: { $in: windowImportIds } },
        ] }).select(docSel).lean() as Promise<any[]>
      : Promise.resolve([] as any[]),
  ])
  addDocs(citingDocs)
  const haveHashes = new Set([...docs.values()].map(d => d.fileHash))
  const pinnedHashes = [...new Set(pinnedToWindow.flatMap(r => (r.grns ?? []).filter((g: any) => (g.challanIds ?? []).some((id: any) => windowIdSet.has(String(id)))).map((g: any) => g.fileHash as string)))]
    .filter(h => !haveHashes.has(h))
  if (pinnedHashes.length) addDocs(await GrnDocument.find({ orgId, ...notTest, ...live, fileHash: { $in: pinnedHashes } }).select(docSel).lean() as any[])

  // ---- 2. GrnReceipt pins for these GRNs (qty-fit / manual), and the pinned dispatches -------------------
  const docHashes = [...docs.values()].map(d => d.fileHash)
  const receipts = docHashes.length
    ? await GrnReceipt.find({ orgId, 'grns.fileHash': { $in: docHashes } }).select('poNumber clientGstin grns.fileHash grns.challanIds grns.matchedBy grns.parsedInvoiceNos').lean() as any[]
    : []
  const uploadByHash = new Map<string, { receiptId: string; poNumber: string; clientGstin: string; upload: any }>()
  for (const r of receipts) for (const g of r.grns ?? []) uploadByHash.set(g.fileHash, { receiptId: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, upload: g })
  // A GrnDocument's own pin (attached from a billing row) outranks the GrnReceipt pin: a human picked the invoice.
  const docPins = (d: any): string[] => ((d.challanIds ?? []) as any[]).map(String)
  const pinnedIds = [...new Set([
    ...[...uploadByHash.values()].flatMap(u => (u.upload.challanIds ?? []).map(String)),
    ...[...docs.values()].flatMap(docPins),
  ])].filter(id => !challans.has(id))
  // GRNs attached to a sheet invoice from its billing row.
  const importPins = (d: any): string[] => ((d.importedInvoiceIds ?? []) as any[]).map(String)
  const pinnedImportIds = [...new Set([...docs.values()].flatMap(importPins))].filter(id => !imports.has(id))
  const [pinnedChallans, pinnedImports] = await Promise.all([
    pinnedIds.length ? Challan.find({ orgId, ...notTest, _id: { $in: pinnedIds } }).select(challanSel).lean() as Promise<any[]> : Promise.resolve([] as any[]),
    pinnedImportIds.length ? ImportedInvoice.find({ orgId, ...notTest, ...live, _id: { $in: pinnedImportIds } }).select(importSel).lean() as Promise<any[]> : Promise.resolve([] as any[]),
  ])
  for (const c of pinnedChallans) challans.set(String(c._id), c)
  for (const i of pinnedImports) imports.set(String(i._id), i)

  // ---- 3. GRN lines → groups by (client, invoice). Date: invoice date → GRN date → the dispatch the GRN is pinned
  // to (an invoice is dated the day it ships; Hyperpure's Excel GRN prints neither date). Still undated ⇒ listed
  // apart and never counted. ----------------------------------------------------------------------------------
  const pinnedDay = (d: any): string | null => {
    const impDays = importPins(d).map(id => imports.get(id)?.invoiceDate).filter(Boolean).sort()
    if (impDays.length) return impDays[0]
    const days = (docPins(d).length ? docPins(d) : ((uploadByHash.get(d.fileHash)?.upload.challanIds ?? []) as any[]))
      .map(id => challans.get(String(id))?.dispatchedAt).filter(Boolean).map((t: any) => istDay(t)).sort()
    return days[0] ?? null
  }
  const groups = new Map<string, Group>()
  for (const d of docs.values()) {
    ;(d.lines ?? []).forEach((l: any) => {
      const fallback = l.invoiceDate ? null : d.grnDate ?? pinnedDay(d)
      const date = l.invoiceDate ?? fallback
      if (!date) return   // surfaced by the undated query below
      const key = `${d.clientGstin}|${l.invoiceKey ?? `grn:${d.fileHash}`}`
      const g: Group = groups.get(key) ?? { key, gstin: d.clientGstin, invoiceKey: l.invoiceKey ?? null, invoiceNo: l.invoiceNo ?? null, lines: [], docs: new Map() }
      g.lines.push({ docId: String(d._id), clientSku: l.clientSku, qty: Number(l.qty) || 0, value: valueOf(l), amountMismatch: !!l.amountMismatch, date, dateSource: l.invoiceDate ? 'invoice' : d.grnDate ? 'grn' : 'dispatch' })
      g.docs.set(String(d._id), d)
      groups.set(key, g)
    })
  }

  // ---- 3b. A GRN printing no invoice number, pinned to several dispatches (Blinkit's consolidated Excel receipting two
  // invoices on one PO): split its lines across them by SKU — each dispatch takes up to what it shipped, oldest first,
  // the rest lands on the last one carrying the SKU (allocateReceived, as reconciliation splits it) — so each invoice
  // row gets its own share instead of one row taking the whole GRN. Value follows the units.
  for (const g of [...groups.values()]) {
    if (g.invoiceKey || g.docs.size !== 1) continue
    const d = [...g.docs.values()][0]
    const pins = (docPins(d).length ? docPins(d) : ((uploadByHash.get(d.fileHash)?.upload.challanIds ?? []) as any[]).map(String))
    const chs = [...new Set(pins)].map(id => challans.get(id)).filter(Boolean)
      .sort((a, b) => new Date(a.dispatchedAt ?? 0).getTime() - new Date(b.dispatchedAt ?? 0).getTime())
    if (chs.length < 2 || chs.length !== new Set(pins).size || chs.some(c => isPlaceholderInvoiceNo(c.externalInvoiceNo))) continue
    const units = chs.map(c => {
      const m = new Map<string, number>()
      for (const l of c.lines ?? []) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
      return { challanId: String(c._id), units: m }
    })
    const alloc = allocateReceived(g.lines.map(l => ({ clientSku: l.clientSku, receivedQty: l.qty })), units)
    const left = new Map<string, Map<string, number>>([...alloc].map(([id, m]) => [id, new Map(m)]))
    const parts = new Map<string, GLine[]>(units.map(u => [u.challanId, []]))
    for (const l of g.lines) {
      const takes = units.map(u => { const t = Math.min(l.qty, left.get(u.challanId)!.get(l.clientSku) ?? 0); return [u.challanId, t] as const }).filter(([, t]) => t > 0)
      if (!takes.length) { parts.get((units.find(u => u.units.has(l.clientSku)) ?? units[units.length - 1]).challanId)!.push(l); continue }
      let rest = l.qty
      for (const [id, t] of takes) {
        const q = Math.min(t, rest); if (!q) continue
        left.get(id)!.set(l.clientSku, (left.get(id)!.get(l.clientSku) ?? 0) - q); rest -= q
        parts.get(id)!.push({ ...l, qty: q, value: l.value == null ? null : r2(l.value * q / l.qty) })
      }
    }
    groups.delete(g.key)
    for (const [id, ls] of parts) if (ls.length) {
      const key = `${g.key}|c:${id}`
      groups.set(key, { ...g, key, lines: ls, challanId: id })
    }
  }

  // ---- 4. Challans + imported invoices that can join a group by invoice key (any date near the window) ------
  // An import filed under its suffixed number (importJoinKey: MS1245_FC beside MFlow's MS001245) is matched by the
  // full number — a GRN citing MS1245_FC joins it, never MFlow's MS001245.
  const strictImportKeys = new Set<string>()
  const noteStrict = (i: any) => { if (i.looseKey !== looseInvoiceKey(i.invoiceNo)) strictImportKeys.add(`${i.clientGstin}|${i.looseKey}`) }
  for (const i of imports.values()) noteStrict(i)
  const groupLoose = (g: Group): string | null => !g.invoiceKey ? null
    : strictImportKeys.has(`${g.gstin}|${g.invoiceKey}`) ? `${g.gstin}|${g.invoiceKey}`
    : `${g.gstin}|${looseInvoiceKey(g.invoiceNo ?? g.invoiceKey)}`
  const groupGstins = [...new Set([...groups.values()].map(g => g.gstin))]
  if (groupGstins.length) {
    // Match on the invoice number alone first (a small read), then load the full dispatch only for the ones that match.
    const wantedKeys = [...new Set([...groups.values()].filter(g => g.invoiceKey).flatMap(g => [looseInvoiceKey(g.invoiceNo ?? g.invoiceKey!), g.invoiceKey!]))]
    const [near, nearImports] = await Promise.all([
      Challan.find({ orgId, ...notTest, status: { $in: DISPATCHED_STATUSES }, clientGstin: { $in: groupGstins },
        dispatchedAt: { $gte: new Date(from.getTime() - 120 * DAY), $lt: new Date(to.getTime() + 120 * DAY) } }).select('clientGstin externalInvoiceNo').lean() as Promise<any[]>,
      wantedKeys.length
        ? ImportedInvoice.find({ orgId, ...notTest, ...live, clientGstin: { $in: groupGstins }, looseKey: { $in: wantedKeys } }).select(importSel).lean() as Promise<any[]>
        : Promise.resolve([] as any[]),
    ])
    for (const i of nearImports) noteStrict(i)
    const wanted = new Set([...groups.values()].map(groupLoose).filter(Boolean))
    const hits = near.filter(c => !challans.has(String(c._id)) && [...looseKeysOf(c.externalInvoiceNo)].some(k => wanted.has(`${c.clientGstin}|${k}`))).map(c => c._id)
    if (hits.length) for (const c of await Challan.find({ orgId, _id: { $in: hits } }).select(challanSel).lean() as any[]) challans.set(String(c._id), c)
    for (const i of nearImports) if (wanted.has(`${i.clientGstin}|${i.looseKey}`)) imports.set(String(i._id), i)
  }
  // ---- 4b. A dispatch and a sheet/PDF invoice under one number are one delivery even with no GRN between them.
  // Bring in the other half from outside the window, so the row lands on the invoice's date with both halves.
  {
    const chKeys = [...new Set([...challans.values()].flatMap(c => [...looseKeysOf(c.externalInvoiceNo)]))]
    const chGstins = [...new Set([...challans.values()].map(c => c.clientGstin))]
    const impWanted = new Set([...imports.values()].map(i => `${i.clientGstin}|${i.looseKey}`))
    const impGstins = [...new Set([...imports.values()].map(i => i.clientGstin))]
    const [moreImports, nearForImports] = await Promise.all([
      chKeys.length
        ? ImportedInvoice.find({ orgId, ...notTest, ...live, clientGstin: { $in: chGstins }, looseKey: { $in: chKeys } }).select(importSel).lean() as Promise<any[]>
        : Promise.resolve([] as any[]),
      impGstins.length
        ? Challan.find({ orgId, ...notTest, status: { $in: DISPATCHED_STATUSES }, clientGstin: { $in: impGstins },
            dispatchedAt: { $gte: new Date(from.getTime() - 120 * DAY), $lt: new Date(to.getTime() + 120 * DAY) } }).select('clientGstin externalInvoiceNo').lean() as Promise<any[]>
        : Promise.resolve([] as any[]),
    ])
    const chWanted = new Set([...challans.values()].flatMap(c => [...looseKeysOf(c.externalInvoiceNo)].map(k => `${c.clientGstin}|${k}`)))
    for (const i of moreImports) if (chWanted.has(`${i.clientGstin}|${i.looseKey}`)) imports.set(String(i._id), i)
    const hits = nearForImports.filter(c => !challans.has(String(c._id)) && [...looseKeysOf(c.externalInvoiceNo)].some(k => impWanted.has(`${c.clientGstin}|${k}`))).map(c => c._id)
    if (hits.length) for (const c of await Challan.find({ orgId, _id: { $in: hits } }).select(challanSel).lean() as any[]) challans.set(String(c._id), c)
  }
  // ---- 5. Merge ----------------------------------------------------------------------------------------
  const noPrefix = (p: string) => p.replace(/^PO-?/i, '')
  const samePo = (a: string, b: string) => poNumbersMatch(a, b) || poNumbersMatch(noPrefix(a), b) || poNumbersMatch(a, noPrefix(b))
  const uf = unionFind()
  // (client | loose invoice key) → the dispatches ('c:') and imported invoices ('m:') answering to it.
  const byLoose = new Map<string, string[]>()
  const addLoose = (gstin: string, k: string, node: string) => { const kk = `${gstin}|${k}`; byLoose.set(kk, [...(byLoose.get(kk) ?? []), node]) }
  for (const [id, c] of challans) { uf.find(`c:${id}`); for (const k of looseKeysOf(c.externalInvoiceNo)) addLoose(c.clientGstin, k, `c:${id}`) }
  for (const [id, i] of imports) { uf.find(`m:${id}`); addLoose(i.clientGstin, i.looseKey, `m:${id}`) }
  for (const g of groups.values()) {
    const node = `g:${g.key}`
    uf.find(node)
    if (g.challanId) { uf.union(node, `c:${g.challanId}`); continue }   // a share of a split GRN (3b)
    // An invoice number joins only when the POs agree too (when both sides name one). The old sheet and MFlow reused
    // the same numbers — even for one client (sheet MS1253, Hyperpure PO 41693910007796 vs MFlow MS001253, Hyperpure
    // PO 36025110004292) — so a number alone can name two different invoices.
    const gPos = [...g.docs.values()].map(d => d.poNumber ?? d.parsedPoNumber).filter(Boolean) as string[]
    const nodePos = (n: string): string[] => n.startsWith('c:') ? (challans.get(n.slice(2))?.poNumbers ?? []) : [imports.get(n.slice(2))?.poNumber].filter(Boolean)
    const poAgrees = (n: string) => { const np = nodePos(n); return !gPos.length || !np.length || gPos.some(a => np.some(b => samePo(a, b))) }
    const gk = groupLoose(g)
    const byKey = (gk ? byLoose.get(gk) ?? [] : []).filter(poAgrees)
    for (const n of byKey) uf.union(node, n)
    const manual = [...g.docs.values()].flatMap(docPins).filter(id => challans.has(id))
    for (const id of manual) uf.union(node, `c:${id}`)
    const manualImp = [...g.docs.values()].flatMap(importPins).filter(id => imports.has(id))
    for (const id of manualImp) uf.union(node, `m:${id}`)
    if (byKey.length || manual.length || manualImp.length) continue
    // No invoice-number match: fall back to the GrnReceipt pin. Join a pinned placeholder-numbered dispatch, or the
    // single dispatch the GRN was pinned to (a human resolved a mismatch by picking it).
    for (const d of g.docs.values()) {
      const pins = ((uploadByHash.get(d.fileHash)?.upload.challanIds ?? []) as any[]).map(String).filter(id => challans.has(id))
      const placeholders = pins.filter(id => isPlaceholderInvoiceNo(challans.get(id).externalInvoiceNo))
      for (const id of placeholders.length ? placeholders : pins.length === 1 ? pins : []) uf.union(node, `c:${id}`)
    }
  }
  // A dispatch and an imported invoice under one number join directly when their POs agree (or either names none) —
  // 76 September invoices showed twice, once from the sheet and once as the dispatch that recorded the delivery.
  for (const nodes of byLoose.values()) {
    const cs = nodes.filter(n => n.startsWith('c:')), ms = nodes.filter(n => n.startsWith('m:'))
    for (const c of cs) for (const m of ms) {
      const cp: string[] = challans.get(c.slice(2))?.poNumbers ?? [], mp = imports.get(m.slice(2))?.poNumber
      if (!cp.length || !mp || cp.some(p => samePo(p, mp))) uf.union(c, m)
    }
  }
  const comps = new Map<string, { groups: Group[]; challans: any[]; imports: any[] }>()
  const compOf = (node: string) => { const r = uf.find(node); const e = comps.get(r) ?? { groups: [], challans: [], imports: [] }; comps.set(r, e); return e }
  for (const g of groups.values()) compOf(`g:${g.key}`).groups.push(g)
  for (const [id, c] of challans) compOf(`c:${id}`).challans.push(c)
  for (const [id, i] of imports) compOf(`m:${id}`).imports.push(i)

  // "PO in system": the GRN was filed against an MFlow PO, or its printed PO matches one ingested since.
  const knownPos = (await knownPosP).filter(Boolean).map(String)
  const aliases = await aliasesP
  const poKnown = (po: string | null | undefined) => !!po && knownPos.some(k => poNumbersMatch(k, po))

  // Legacy challans carry no poNumbers tag — recover the PO from each line's job (dispatchAttribution's rule).
  const untaggedJobIds = [...challans.values()].filter(c => !(c.poNumbers ?? []).length).flatMap(c => (c.lines ?? []).map((l: any) => l.jobId)).filter(Boolean)
  const jobPo = new Map<string, string>()
  if (untaggedJobIds.length) {
    for (const j of await ProductionJob.find({ orgId, _id: { $in: untaggedJobIds } }).select('poNumber').lean() as any[]) if (j.poNumber) jobPo.set(String(j._id), j.poNumber)
  }
  const posOf = (c: any): string[] => (c.poNumbers ?? []).length
    ? c.poNumbers
    : [...new Set<string>((c.lines ?? []).map((l: any) => jobPo.get(String(l.jobId))).filter(Boolean))]

  // MFlow's own tax invoices for these dispatches: their date is the day the goods shipped, so it decides the row's month.
  const compChallanIds = [...new Set([...comps.values()].flatMap(c => c.challans.map((ch: any) => String(ch._id))))]
  const issuedDayByChallan = new Map<string, string>()
  if (compChallanIds.length) {
    for (const i of await Invoice.find({ orgId, challanId: { $in: compChallanIds } }).select('challanId invoiceDate').lean() as any[]) {
      if (i.invoiceDate) issuedDayByChallan.set(String(i.challanId), istDay(i.invoiceDate))
    }
  }

  // ---- 6. Rows ----------------------------------------------------------------------------------------
  const rows: RegisterRow[] = []
  const pinRows: { row: RegisterRow; up: { receiptId: string; poNumber: string; clientGstin: string; upload: any } }[] = []
  for (const [root, comp] of comps) {
    const gLines = comp.groups.flatMap(g => g.lines)
    const chs = [...comp.challans].sort((a, b) => new Date(a.dispatchedAt ?? 0).getTime() - new Date(b.dispatchedAt ?? 0).getTime())
    const imps = [...comp.imports].sort((a, b) => String(a.invoiceDate).localeCompare(String(b.invoiceDate)))
    // A dispatch MFlow made from a GRN (GRNDISP-*) is dated the day the GRN was recorded, not the day it shipped.
    const realChs = chs.filter(c => !String(c.challanNo ?? '').startsWith('GRNDISP-'))
    let date: string | null, dateSource: RegisterRow['dateSource']
    // The invoice's own date wins, because that is the day it shipped; a GRN can come days later (MS001351: invoiced
    // 27 Oct, GRN 7 Nov, sat in November). MFlow's own invoice first: some clients print the GRN date as the "invoice
    // date" on their GRN (MS001298: invoiced 21 Oct, printed 24 Oct). Then the GRN's printed date, then the sheet/PDF
    // invoice's, then a dispatch MFlow really made, and only then a GRN date (MS1114 — invoiced 25 Sep, GRN 1 Oct).
    const issuedDay = chs.map(c => issuedDayByChallan.get(String(c._id))).filter((d): d is string => !!d).sort()[0]
    const invLine = gLines.filter(l => l.dateSource === 'invoice').reduce<GLine | null>((m, l) => (!m || l.date < m.date ? l : m), null)
    if (issuedDay) {
      date = issuedDay; dateSource = 'invoice'
    } else if (invLine) {
      date = invLine.date; dateSource = 'invoice'
    } else if (imps[0]?.invoiceDate) {
      date = imps[0].invoiceDate; dateSource = 'invoice'
    } else if (realChs[0]?.dispatchedAt) {
      date = istDay(realChs[0].dispatchedAt); dateSource = 'dispatch'
    } else if (gLines.length) {
      const first = gLines.reduce((m, l) => (l.date < m.date ? l : m))
      date = first.date; dateSource = first.dateSource
    } else if (chs.length) {
      date = chs[0]?.dispatchedAt ? istDay(chs[0].dispatchedAt) : null; dateSource = 'dispatch'
    } else {
      date = imps[0]?.invoiceDate ?? null; dateSource = 'invoice'
    }
    if (!inWindow(date)) continue

    const gstin = comp.groups[0]?.gstin ?? chs[0]?.clientGstin ?? imps[0].clientGstin
    const groupDocs = [...new Map(comp.groups.flatMap(g => [...g.docs])).values()]
    // A sheet/PDF invoice on the row IS the bill for the delivery a dispatch here recorded (deliveries billed from the
    // sheet were also entered in MFlow as dispatches, under the sheet's number or as a GRN-recognised dispatch) — so
    // its total is the invoice value, never added to the dispatch's. A Firstclub PO recorded as one big dispatch but
    // billed as several sheet invoices would otherwise show the whole PO on each. (MFlow-issued invoices never join an
    // imported one: the import skips numbers MFlow issued.)
    const invoiceValue = imps.length ? r2(imps.reduce((s, i) => s + (Number(i.total) || 0), 0))
      : chs.length ? r2(chs.reduce((s, c) => s + invoiceValueOf(c.lines, c.gstMode ?? 'inter'), 0))
      : null
    const grnValue = gLines.length ? r2(gLines.reduce((s, l) => s + (l.value ?? 0), 0)) : null

    let status: RowStatus
    if (gLines.length && imps.length) {
      // A sheet invoice has no item lines: compare the money (±₹1). It wins over a dispatch on the same row — it is the
      // bill; that dispatch may be a whole PO the sheet billed as several invoices.
      const d = r2((grnValue ?? 0) - (invoiceValue ?? 0))
      status = Math.abs(d) <= 1 ? 'received' : d < 0 ? 'short' : 'excess'
    } else if (gLines.length && chs.length) {
      const diff = new Map<string, number>()
      for (const c of chs) for (const l of c.lines ?? []) diff.set(l.clientSku, (diff.get(l.clientSku) ?? 0) - (Number(l.dispatchedUnits) || 0))
      // The client's other code for a shipped product is that product (skuAliases), not a short plus an extra.
      const shipped = new Set(diff.keys())
      for (const l of gLines) {
        const sku = aliasGrnSku(aliases, gstin, l.clientSku, shipped)
        diff.set(sku, (diff.get(sku) ?? 0) + l.qty)
      }
      const ds = [...diff.values()]
      status = ds.some(d => d < 0) ? 'short' : ds.some(d => d > 0) ? 'excess' : 'received'
    } else if (chs.length || imps.length) {
      status = 'awaiting'
    } else {
      status = groupDocs.some(d => d.poNumber || poKnown(d.parsedPoNumber)) ? 'no_dispatch' : 'no_po'
    }

    const ch0 = chs[0]
    const printedNo = comp.groups.find(g => g.invoiceNo)?.invoiceNo ?? null
    const challanNo = chs.map(c => c.externalInvoiceNo).find(n => !isPlaceholderInvoiceNo(n)) ?? null
    const pos = new Set<string>(chs.flatMap(posOf))
    for (const d of groupDocs) { const p = d.poNumber ?? d.parsedPoNumber; if (p) pos.add(p) }
    for (const i of imps) if (i.poNumber) pos.add(i.poNumber)
    const uploads = groupDocs.map(d => uploadByHash.get(d.fileHash)).filter(Boolean) as { receiptId: string; poNumber: string; clientGstin: string; upload: any }[]

    const row: RegisterRow = {
      rowId: root,
      date, dateSource,
      invoiceNo: challanNo ? String(challanNo).trim() : imps[0]?.invoiceNo ?? printedNo,
      invoiceNoSource: ch0 && (ch0.invoiceNoSource === 'grn' || ch0.invoiceNoSource === 'credit_note') ? ch0.invoiceNoSource : !ch0 && imps.length ? 'sheet' : 'dispatch',
      poNumbers: [...pos],
      clientGstin: gstin,
      clientName: ch0?.clientName ?? imps[0]?.clientName ?? groupDocs[0]?.clientName ?? null,
      customer: customerOf(gstin, ch0?.clientName ?? imps[0]?.clientName ?? groupDocs[0]?.clientName),
      channel: channelOf(gstin),
      orderedValue: null, orderedPos: [],
      invoiceValue, grnValue,
      variance: invoiceValue != null && grnValue != null ? r2(invoiceValue - grnValue) : null,
      grnUnits: gLines.length ? gLines.reduce((s, l) => s + l.qty, 0) : null,
      status,
      unpricedLines: gLines.filter(l => l.value == null).length,
      amountMismatch: gLines.some(l => l.amountMismatch),
      challanIds: chs.map(c => String(c._id)), invoiceIds: [],
      importedInvoiceIds: imps.map(i => String(i._id)), dispatchInMflow: chs.length > 0, dispatchedUnder: [],
      dispatchDate: realChs[0]?.dispatchedAt ? istDay(realChs[0].dispatchedAt) : imps[0]?.dispatchDate ?? (chs[0]?.dispatchedAt ? istDay(chs[0].dispatchedAt) : null),
      dispatchDateAssumed: !realChs.length && !!imps.length && imps[0].dispatchDateSource !== 'sheet',
      dispatchTime: timedDispatch(realChs[0]?.dispatchedAt),
      correctedAt: timedDispatch(realChs[0]?.dispatchedAt) ? iso(realChs[0].amendedAt) : null,
      grnDocs: groupDocs.map(d => ({ id: String(d._id), fileUrl: d.fileUrl ?? null, fileRemoved: !!d.fileRemovedAt, grnNumber: d.grnNumber ?? null,
        value: r2(gLines.filter(l => l.docId === String(d._id)).reduce((s, l) => s + (l.value ?? 0), 0)), source: d.source ?? null, uploadedAt: iso(d.uploadedAt) })),
      importedInvoices: imps.map(i => ({ id: String(i._id), invoiceNo: i.invoiceNo, total: Number(i.total) || 0, source: i.source === 'pdf' ? 'pdf' : 'sheet', fileUrl: i.fileUrl ?? null })),
      matchedByQty: uploads.some(u => u.upload.matchedBy === 'qty_fit'),
      pin: null,
    }
    rows.push(row)
    // A GRN-only row whose single GRN is filed against an MFlow PO can be pinned to one of that PO's dispatches.
    if (!chs.length && !imps.length && groupDocs.length === 1 && uploads.length === 1) pinRows.push({ row, up: uploads[0] })
  }

  await Promise.all(pinRows.map(async ({ row, up }) => {
    const cands = await candidateChallans(orgId, up.poNumber, up.clientGstin)
    if (!cands.length) return
    const cdocs = new Map(((await Challan.find({ orgId, _id: { $in: cands.map(c => c.challanId) } }).select('lines.dispatchedUnits lines.unitSellPrice lines.gstRate gstMode externalInvoiceNo dispatchedAt').lean()) as any[]).map(d => [String(d._id), d]))
    row.pin = {
      grnReceiptId: up.receiptId, fileHash: up.upload.fileHash, parsedInvoiceNos: up.upload.parsedInvoiceNos ?? [],
      candidates: cands.map(c => {
        const d = cdocs.get(c.challanId)
        return { challanId: c.challanId, invoiceNo: isPlaceholderInvoiceNo(d?.externalInvoiceNo) ? null : d.externalInvoiceNo,
                 dispatchedAt: iso(d?.dispatchedAt), invoiceValue: d ? invoiceValueOf(d.lines, d.gstMode ?? 'inter') : 0 }
      }),
    }
  }))
  // Ordered value per PO, then onto each row. A row's poNumbers can be a GRN's printed spelling of the PO, so a number
  // with no exact hit is resolved to a known MFlow PO by poNumbersMatch (same rule as "PO in system" above).
  // The issued invoice behind each row, so its ₹ can open the PDF. Only dispatches raised as MFlow invoices have one;
  // older dispatches with a hand-typed invoice number get none, and their amount stays plain text.
  const allChallanIds = [...new Set(rows.flatMap(r => r.challanIds))]
  // Undated GRN lines (step 7) don't depend on the rows — read alongside.
  const undatedDocsP = GrnDocument.find({ orgId, ...notTest, ...live, grnDate: null, lines: { $elemMatch: { invoiceDate: null } }, 'challanIds.0': { $exists: false }, 'importedInvoiceIds.0': { $exists: false } })
    .select('fileHash fileUrl source uploadedAt clientGstin clientName grnNumber poNumber parsedPoNumber lines.invoiceDate lines.invoiceNo lines.clientSku lines.qty lines.value').lean() as Promise<any[]>
  const [orderedByPo, invs] = await Promise.all([
    orderedValueByPo(orgId, rows.flatMap(r => r.poNumbers), knownPos),
    allChallanIds.length ? Invoice.find({ orgId, challanId: { $in: allChallanIds } }).select('challanId').lean() as Promise<any[]> : Promise.resolve([] as any[]),
  ])
  const invByChallan = new Map<string, string>()
  for (const i of invs) invByChallan.set(String(i.challanId), String(i._id))
  for (const r of rows) r.invoiceIds = r.challanIds.map(id => invByChallan.get(id)).filter((x): x is string => !!x)
  for (const r of rows) {
    const canon = [...new Set(r.poNumbers.map(p => orderedByPo.resolve(p)).filter((p): p is string => !!p))]
    r.orderedPos = canon.map(p => ({ poNumber: p, value: orderedByPo.value.get(p) ?? 0 }))
    r.orderedValue = canon.length ? r2(r.orderedPos.reduce((s, x) => s + x.value, 0)) : null
  }
  // FirstClub bills one PO over several sheet invoices, while MFlow recorded the PO's GRNs as one dispatch (GRNDISP-*)
  // carrying a single invoice number — so the PO's other invoices showed "dispatch not in MFlow" for goods MFlow had
  // already dispatched. Count those as dispatched, naming the invoice number the dispatch sits under. Display only.
  // The PO is the sheet's (a FirstClub GRN can print another PO, or its own number), matched loosely: the sheet writes
  // "PO-186692" for MFlow's PO-186692-FRHBLRKKH01.
  const lumpRows = rows.filter(r => !r.dispatchInMflow && r.importedInvoiceIds.length)
  if (lumpRows.length) {
    const lumps = await Challan.find({ orgId, ...notTest, status: { $in: DISPATCHED_STATUSES }, challanNo: /^GRNDISP-/,
      clientGstin: { $in: [...new Set(lumpRows.map(r => r.clientGstin))] } }).select('clientGstin poNumbers externalInvoiceNo').lean() as any[]
    for (const r of lumpRows) {
      const sheetPos = r.importedInvoiceIds.map(id => imports.get(id)?.poNumber).filter(Boolean) as string[]
      const rowPos = sheetPos.length ? sheetPos : r.poNumbers
      const under = lumps.filter(c => c.clientGstin === r.clientGstin && (c.poNumbers ?? []).some((p: string) => rowPos.some(q => samePo(p, q))))
      if (!under.length) continue
      r.dispatchInMflow = true
      r.dispatchedUnder = [...new Set(under.map(c => c.externalInvoiceNo).filter((n: any) => n && !isPlaceholderInvoiceNo(n)) as string[])]
    }
  }

  rows.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.invoiceNo ?? '').localeCompare(a.invoiceNo ?? ''))

  // ---- 7. Undated GRN lines (no invoice date, no GRN date) — any period; out of every total until dated ----
  // A GRN attached to a dispatch from a billing row is dated by that dispatch, so it is never "undated".
  const undatedDocs = await undatedDocsP
  const undatedHashes = undatedDocs.map(d => d.fileHash)
  const pos = [...orderedByPo.value.keys()]
  const [pinnedUndatedRecs, grnByPo, recvUnitsByPo, dispatchesByPo] = await Promise.all([
    undatedHashes.length
      ? GrnReceipt.find({ orgId, grns: { $elemMatch: { fileHash: { $in: undatedHashes }, 'challanIds.0': { $exists: true } } } }).select('grns.fileHash grns.challanIds').lean() as Promise<any[]>
      : Promise.resolve([] as any[]),
    grnToDateByPo(orgId, pos), grnReceivedUnitsByPo(orgId, pos), dispatchesOfPos(orgId, pos),
  ])
  const pinnedUndated = new Set<string>(pinnedUndatedRecs.flatMap(r => (r.grns ?? []).filter((g: any) => (g.challanIds ?? []).length).map((g: any) => g.fileHash)))
  const undated: UndatedLine[] = []
  for (const d of undatedDocs) if (!pinnedUndated.has(d.fileHash)) (d.lines ?? []).forEach((l: any, i: number) => {
    if (l.invoiceDate) return
    undated.push({
      grnDocId: String(d._id), lineIdx: i, fileUrl: d.fileUrl ?? null, grnNumber: d.grnNumber ?? null, uploadedAt: iso(d.uploadedAt)!,
      clientGstin: d.clientGstin, customer: customerOf(d.clientGstin, d.clientName), channel: channelOf(d.clientGstin),
      invoiceNo: l.invoiceNo ?? null, clientSku: l.clientSku, qty: Number(l.qty) || 0, value: valueOf(l),
    })
  })
  const shownUndated = undatedDocs.filter(d => !pinnedUndated.has(d.fileHash))
  const targets = await invoiceTargetsByPo(orgId, shownUndated.map(d => ({ clientGstin: d.clientGstin, poNumber: d.poNumber ?? d.parsedPoNumber ?? null })))
  const undatedGrns: UndatedGrn[] = shownUndated.map(d => {
    const ls = (d.lines ?? []).filter((l: any) => !l.invoiceDate)
    const po = d.poNumber ?? d.parsedPoNumber ?? null
    return {
      grnDocId: String(d._id), fileHash: d.fileHash, fileUrl: d.fileUrl ?? null, grnNumber: d.grnNumber ?? null, uploadedAt: iso(d.uploadedAt)!, source: d.source ?? null,
      clientGstin: d.clientGstin, customer: customerOf(d.clientGstin, d.clientName), channel: channelOf(d.clientGstin), poNumber: po,
      lines: ls.length, units: ls.reduce((n: number, l: any) => n + (Number(l.qty) || 0), 0), value: r2(ls.reduce((n: number, l: any) => n + (l.value ?? 0), 0)),
      invoiceNos: [...new Set<string>(ls.map((l: any) => l.invoiceNo).filter(Boolean))],
      targets: po ? targets.get(`${d.clientGstin}|${po}`) ?? [] : [],
    }
  }).sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))
  const poTotals: Record<string, PoTotals> = {}
  for (const [po, ordered] of orderedByPo.value) {
    const orderedUnits = orderedByPo.units.get(po) ?? 0
    const recv = recvUnitsByPo.get(po)
    poTotals[po] = {
      ordered, grnToDate: grnByPo.get(po) ?? 0,
      fillRate: recv != null && orderedUnits > 0 ? recv / orderedUnits : null,
      orderedUnits, receivedUnits: recv ?? null,
      dispatches: dispatchesByPo.get(po) ?? [],
    }
  }
  return { rows, undated, undatedGrns, poTotals }
}

// The invoice rows a GRN for (client, PO) could belong to: the client's dispatches on that PO (one per invoice number)
// and its sheet invoices on that PO, oldest first, each with its invoice value and whether a GRN already joins it.
// One read per collection for all pairs (PO spellings with and without a "PO-" prefix).
export async function invoiceTargetsByPo(orgId: string, pairs: { clientGstin: string; poNumber: string | null }[]): Promise<Map<string, InvoiceTarget[]>> {
  const out = new Map<string, InvoiceTarget[]>()
  const want = pairs.filter((p): p is { clientGstin: string; poNumber: string } => !!p.poNumber)
  if (!want.length) return out
  const noPrefix = (p: string) => p.replace(/^PO-?/i, '')
  const samePo = (a: string, b: string) => poNumbersMatch(a, b) || poNumbersMatch(noPrefix(a), noPrefix(b))
  const spellings = [...new Set(want.flatMap(p => [p.poNumber, noPrefix(p.poNumber), `PO-${noPrefix(p.poNumber)}`]))]
  const gstins = [...new Set(want.map(p => p.clientGstin))]
  const [chs, imps] = await Promise.all([
    Challan.find({ orgId, isTest: { $ne: true }, status: { $in: DISPATCHED_STATUSES }, clientGstin: { $in: gstins }, poNumbers: { $in: spellings } })
      .select('clientGstin poNumbers externalInvoiceNo dispatchedAt gstMode lines.dispatchedUnits lines.unitSellPrice lines.gstRate').sort({ dispatchedAt: 1 }).lean() as Promise<any[]>,
    ImportedInvoice.find({ orgId, isTest: { $ne: true }, removedAt: null, clientGstin: { $in: gstins }, poNumber: { $in: spellings } })
      .select('clientGstin poNumber invoiceNo invoiceDate dispatchDate total looseKey').sort({ invoiceDate: 1 }).lean() as Promise<any[]>,
  ])
  // Which of them already have a GRN: attached to them, or citing their invoice number.
  const ids = [...chs, ...imps].map(x => x._id)
  const keys = [...new Set(chs.flatMap(c => isPlaceholderInvoiceNo(c.externalInvoiceNo) ? [] : [...invoiceNoKeys(c.externalInvoiceNo)]))]
  const withGrn = ids.length ? await GrnDocument.find({ orgId, isTest: { $ne: true }, removedAt: null, $or: [
    { challanIds: { $in: ids } }, { importedInvoiceIds: { $in: ids } }, ...(keys.length ? [{ 'lines.invoiceKey': { $in: keys } }] : []),
  ] }).select('challanIds importedInvoiceIds clientGstin lines.invoiceKey').lean() as any[] : []
  const grnIds = new Set(withGrn.flatMap(d => [...(d.challanIds ?? []), ...(d.importedInvoiceIds ?? [])].map(String)))
  const grnKeys = new Set(withGrn.flatMap(d => (d.lines ?? []).map((l: any) => `${d.clientGstin}|${l.invoiceKey}`)))
  for (const p of want) {
    const k = `${p.clientGstin}|${p.poNumber}`
    if (out.has(k)) continue
    const byInv = new Map<string, InvoiceTarget>()
    for (const c of chs) {
      if (c.clientGstin !== p.clientGstin || !(c.poNumbers ?? []).some((x: string) => samePo(x, p.poNumber))) continue
      const placeholder = isPlaceholderInvoiceNo(c.externalInvoiceNo)
      const key = !placeholder && c.externalInvoiceNo ? `i:${looseInvoiceKey(c.externalInvoiceNo)}` : `c:${c._id}`
      const has = grnIds.has(String(c._id)) || (!placeholder && [...invoiceNoKeys(c.externalInvoiceNo)].some(x => grnKeys.has(`${c.clientGstin}|${x}`)))
      const t = byInv.get(key)
      if (t) { t.ids.push(String(c._id)); t.value = r2((t.value ?? 0) + invoiceValueOf(c.lines, c.gstMode ?? 'inter')); t.hasGrn ||= has }
      else byInv.set(key, { kind: 'challan', ids: [String(c._id)], invoiceNo: placeholder ? null : c.externalInvoiceNo ?? null,
        date: c.dispatchedAt ? istDay(c.dispatchedAt) : null, value: invoiceValueOf(c.lines, c.gstMode ?? 'inter'), hasGrn: has })
    }
    const sheet = imps.filter(i => i.clientGstin === p.clientGstin && samePo(i.poNumber, p.poNumber)).map(i => ({
      kind: 'imported' as const, ids: [String(i._id)], invoiceNo: i.invoiceNo, date: i.dispatchDate ?? i.invoiceDate ?? null,
      value: Number(i.total) || 0, hasGrn: grnIds.has(String(i._id)),
    }))
    out.set(k, [...byInv.values(), ...sheet])
  }
  return out
}

// GST-inclusive ordered value per client PO number, read from the live PO (sourcePos is rewritten in place by PO
// revisions, so this is the current order). A PO number on several non-discarded drafts takes the newest one —
// summing them would double-count a re-ingested PO. Legacy single-PO drafts (no sourcePos) use the top-level lines.
// Unpriced lines count ₹0, matching how the GRN side treats an unpriced line.
async function orderedValueByPo(orgId: string, poNumbers: string[], knownPos: string[]) {
  const wanted = [...new Set(poNumbers.filter(Boolean))]
  const resolved = new Map<string, string | null>()
  for (const p of wanted) resolved.set(p, knownPos.find(k => k === p) ?? knownPos.find(k => poNumbersMatch(k, p)) ?? null)
  const canon = [...new Set([...resolved.values(), ...wanted].filter((p): p is string => !!p))]
  const value = new Map<string, number>()
  const units = new Map<string, number>()
  if (canon.length) {
    const drafts = await PoDraft.find({ orgId, status: { $ne: 'discarded' }, $or: [{ 'sourcePos.poNumber': { $in: canon } }, { poNumber: { $in: canon } }] })
      .sort({ createdAt: 1 }).select('poNumber sourcePos.poNumber sourcePos.lines.qty sourcePos.lines.unitPrice sourcePos.lines.gstRate lines.qty lines.unitPrice lines.gstRate').lean() as any[]
    const unitsOf = (lines: any[]) => (lines ?? []).reduce((s, l) => s + (Number(l.qty) || 0), 0)
    const valueOf = (lines: any[]) => r2((lines ?? []).reduce((s, l) => s + lineValue(Number(l.qty) || 0, Number(l.unitPrice) || 0, Number(l.gstRate) || 0, 'inter'), 0))
    // Oldest first, so a newer draft for the same PO number overwrites.
    for (const d of drafts) {
      if ((d.sourcePos ?? []).length) for (const sp of d.sourcePos) { if (sp.poNumber) { value.set(sp.poNumber, valueOf(sp.lines)); units.set(sp.poNumber, unitsOf(sp.lines)) } }
      else if (d.poNumber) { value.set(d.poNumber, valueOf(d.lines)); units.set(d.poNumber, unitsOf(d.lines)) }
    }
  }
  return { value, units, resolve: (p: string) => { const c = resolved.get(p) ?? p; return value.has(c) ? c : null } }
}

// Every non-test dispatch tagged with each PO, any period, oldest first.
async function dispatchesOfPos(orgId: string, poNumbers: string[]): Promise<Map<string, { challanId: string; dispatchedAt: string }[]>> {
  const out = new Map<string, { challanId: string; dispatchedAt: string }[]>()
  if (!poNumbers.length) return out
  const wanted = new Set(poNumbers)
  const chs = await Challan.find({ orgId, isTest: { $ne: true }, status: { $in: DISPATCHED_STATUSES }, poNumbers: { $in: poNumbers } })
    .sort({ dispatchedAt: 1 }).select('poNumbers dispatchedAt').lean() as any[]
  for (const c of chs) for (const p of c.poNumbers ?? []) if (wanted.has(p)) {
    out.set(p, [...(out.get(p) ?? []), { challanId: String(c._id), dispatchedAt: iso(c.dispatchedAt)! }])
  }
  return out
}

// Units received per PO across every GRN on its GrnReceipt — the same source and sum the Dispatcher's Fill % uses
// (routes/challans.ts grn-overview). A PO with no GrnReceipt is absent from the map, not 0.
async function grnReceivedUnitsByPo(orgId: string, poNumbers: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!poNumbers.length) return out
  const recs = await GrnReceipt.find({ orgId, poNumber: { $in: poNumbers } }).select('poNumber grns.parsedLines.receivedQty').lean() as any[]
  for (const r of recs) {
    let u = 0
    for (const g of (r.grns ?? [])) for (const l of (g.parsedLines ?? [])) u += Number(l.receivedQty) || 0
    out.set(r.poNumber, (out.get(r.poNumber) ?? 0) + u)
  }
  return out
}

// Lifetime GRN value per MFlow PO: every non-test GRN filed against it (GrnDocument.poNumber), or — when filing found
// no PO — whose printed PO number is that PO. Same per-line value the register rows use; unpriced lines count ₹0.
async function grnToDateByPo(orgId: string, poNumbers: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!poNumbers.length) return out
  const docs = await GrnDocument.find({ orgId, isTest: { $ne: true }, removedAt: null, $or: [
    { poNumber: { $in: poNumbers } }, { poNumber: null, parsedPoNumber: { $in: poNumbers } },
  ] }).select('poNumber parsedPoNumber lines.value').lean() as any[]
  for (const d of docs) {
    const po = d.poNumber ?? d.parsedPoNumber
    out.set(po, r2((out.get(po) ?? 0) + (d.lines ?? []).reduce((s: number, l: any) => s + (l.value ?? 0), 0)))
  }
  return out
}
