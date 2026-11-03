import ExcelJS from 'exceljs'
import crypto from 'crypto'
import ImportedInvoice from '../models/ImportedInvoice'
import Invoice from '../models/Invoice'
import Challan from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import PoDraft from '../models/PoDraft'
import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import { looseInvoiceKey, normInvoiceNo, invoiceSuffix, importJoinKey } from './grnParse'
import { poNumbersMatch } from './grnMatch'
import { resolveTermsDays, dueFrom } from './accountEntries'
import { redateGrnDispatchesForInvoices } from './grnDispatchDate'

// Import pre-MFlow invoices from the Google Sheet's "B2B Summary" tab (spec 2026-10-18-imported-invoices-from-sheet.md).
// preview() and commit() share one pure-ish plan so the person approves exactly what gets written; commit re-parses the
// file server-side — amounts never come from the request body.

export const IMPORT_CUTOFF = '2026-09-01'      // user decision: older invoices are too old to reconcile
export const IMPORT_UID = 'sheet-import'
// Still owed that counts as paid: rounding, or the ~0.1% clients deduct at source (TDS u/s 194Q) — 225 of the 242
// paid rows in the sheet (Sep–Oct 2026) are short by ≤ 0.12%; the next is 2.9%.
export const settledTolerance = (total: number) => Math.max(10, total * 0.005)

export interface SheetRow {
  sheetRow: number; sheetInvoiceNo: string; invoiceDate: string | null; dispatchDate: string | null; poNumber: string | null
  total: number | null; grnValue: number | null
  receivedOn: string | null; receivedAmount: number | null; pending: number | null
  utr: string | null; txnId: string | null; flag: string | null
}

// ---- parsing ------------------------------------------------------------------------------------------------

const cellText = (v: any): any => {
  if (v == null) return null
  if (v instanceof Date) return v
  if (typeof v === 'object') {
    if ('result' in v) return cellText(v.result)
    if (Array.isArray(v.richText)) return v.richText.map((r: any) => r.text).join('')
    if ('text' in v) return cellText(v.text)
    if ('error' in v) return null
    return null
  }
  return v
}
const str = (v: any): string | null => { const t = cellText(v); if (t == null) return null; const s = t instanceof Date ? t.toISOString().slice(0, 10) : String(t).trim(); return s || null }

// '₹ 1,234.50' → 1234.5 · '(3,791)' → -3791 · '₹ -' → 0 · 'Blinkit' → null
export function parseAmount(v: any): number | null {
  const t = cellText(v)
  if (typeof t === 'number') return Number.isFinite(t) ? t : null
  if (t == null || t instanceof Date) return null
  const s = String(t).replace(/[₹,\s]/g, '')
  if (s === '-' || s === '') return s === '-' ? 0 : null
  const neg = /^\(.*\)$/.test(s)
  const n = Number(s.replace(/[()]/g, ''))
  return Number.isFinite(n) ? (neg ? -n : n) : null
}

// A real date cell, or 'DD-MM-YYYY' / 'DD/MM/YYYY' text → 'YYYY-MM-DD'. Anything else → null.
export function parseSheetDate(v: any): string | null {
  const t = cellText(v)
  if (t instanceof Date) return isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10)
  const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(String(t ?? '').trim())
  if (!m) return null
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

const HEADERS: Record<keyof Omit<SheetRow, 'sheetRow'>, string[]> = {
  sheetInvoiceNo: ['invoice number', 'invoice no', 'invoice no.'], invoiceDate: ['invoice date'], poNumber: ['po', 'po number', 'po no'],
  dispatchDate: ['dispatch date', 'dispatched on', 'dispatched date', 'date of dispatch'],
  total: ['invoice total'], grnValue: ['grn'], receivedOn: ['received on'], receivedAmount: ['received from vendor'],
  pending: ['pending'], utr: ['utr'], txnId: ['txn id'], flag: ['flag/vendor', 'flag'],
}

// The summary tab is the sheet whose header row (within the first 10 rows) has "Invoice Number".
export async function parseInvoiceSheet(dataBase64: string): Promise<SheetRow[]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(dataBase64, 'base64') as any)
  for (const ws of wb.worksheets) {
    for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
      const cols = new Map<string, number>()
      ws.getRow(r).eachCell((c, i) => { const t = str(c.value); if (t) cols.set(t.toLowerCase(), i) })
      if (!cols.has('invoice number')) continue
      const col = (k: keyof typeof HEADERS) => HEADERS[k].map(h => cols.get(h)).find(i => i != null) ?? null
      const at = (row: ExcelJS.Row, k: keyof typeof HEADERS) => { const i = col(k); return i == null ? null : row.getCell(i).value }
      const out: SheetRow[] = []
      for (let i = r + 1; i <= ws.rowCount; i++) {
        const row = ws.getRow(i)
        const inv = str(at(row, 'sheetInvoiceNo'))
        if (!inv) continue
        out.push({
          sheetRow: i, sheetInvoiceNo: inv, invoiceDate: parseSheetDate(at(row, 'invoiceDate')), dispatchDate: parseSheetDate(at(row, 'dispatchDate')), poNumber: str(at(row, 'poNumber')),
          total: parseAmount(at(row, 'total')), grnValue: parseAmount(at(row, 'grnValue')),
          receivedOn: str(at(row, 'receivedOn')), receivedAmount: parseAmount(at(row, 'receivedAmount')), pending: parseAmount(at(row, 'pending')),
          utr: str(at(row, 'utr')), txnId: str(at(row, 'txnId')), flag: str(at(row, 'flag')),
        })
      }
      return out
    }
  }
  throw Object.assign(new Error('no_summary_tab'), { code: 'no_summary_tab' })
}

// ---- payment ------------------------------------------------------------------------------------------------

// Paid or part-paid only where the sheet records a receipt (user decision); otherwise the whole total is owed.
export function paymentOf(r: Pick<SheetRow, 'total' | 'receivedOn' | 'receivedAmount' | 'pending'>): { paid: boolean; outstanding: number; arStatus: 'open' | 'settled' } {
  const total = r.total ?? 0
  const paid = !!r.receivedOn || (r.receivedAmount != null && r.receivedAmount > 0)
  const outstanding = !paid ? total
    : r.pending != null ? Math.max(0, r.pending)
    : Math.max(0, total - (r.receivedAmount ?? 0))
  const rounded = Math.round(outstanding * 100) / 100
  return { paid, outstanding: rounded, arStatus: rounded <= settledTolerance(total) ? 'settled' : 'open' }
}

// ---- plan ---------------------------------------------------------------------------------------------------

export type IssueCode = 'client_unresolved' | 'number_clash' | 'number_reused' | 'in_mflow' | 'already_imported' | 'duplicate_in_sheet' | 'grn_po_differs' | 'previously_removed' | 'separate_from_mflow'
export interface PlanRow {
  sheetRow: number; sheetInvoiceNo: string; invoiceNo: string; invoiceDate: string; poNumber: string | null; total: number
  dispatchDate: string; dispatchDateSource: 'sheet' | 'invoice_date'
  clientGstin: string | null; clientName: string | null; clientSource: 'mflow' | 'suggested' | 'chosen' | null
  paid: boolean; receivedOn: string | null; receivedAmount: number | null; outstanding: number; arStatus: 'open' | 'settled'
  issues: { code: IssueCode; detail: string }[]
  joinKey: string                       // ImportedInvoice.looseKey this row is filed under (importJoinKey)
  decision: 'import' | 'skip'
  renames: { invoiceId: string; challanId: string | null; from: string; to: string; clientName: string | null }[]
  raw: SheetRow
}
export interface Plan {
  rows: PlanRow[]
  clients: { gstin: string; name: string }[]
  summary: { parsed: number; beforeCutoff: number; notAnInvoice: number; inScope: number; toImport: number; toSkip: number; invoiced: number; outstanding: number; issues: Record<string, number> }
}
export type Decisions = Record<string, { skip?: boolean; clientGstin?: string }>

const digitsOnly = (po: string) => po.replace(/^PO-?/i, '')
const shapeOf = (po: string) => po.toUpperCase().slice(0, 2) + po.toUpperCase().slice(2).replace(/\d/g, '#')
const poMatch = (a: string, b: string) => poNumbersMatch(a, b) || poNumbersMatch(a, digitsOnly(b)) || poNumbersMatch(digitsOnly(a), digitsOnly(b))

export async function buildPlan(orgId: string, sheet: SheetRow[], decisions: Decisions = {}): Promise<Plan> {
  // Clients MFlow knows, and the client of every PO it has seen (POs, dispatches, GRNs).
  const terms = await ClientTerms.find({ orgId }).select('clientGstin clientName shortName').lean() as any[]
  const nameOf = new Map<string, string>(terms.map(t => [String(t.clientGstin), t.shortName || t.clientName || t.clientGstin]))
  const clients = terms.map(t => ({ gstin: String(t.clientGstin), name: t.shortName || t.clientName || t.clientGstin })).sort((a, b) => a.name.localeCompare(b.name))
  const poClient = new Map<string, string>()
  for (const d of await PoDraft.find({ orgId }).select('poNumber clientGstin sourcePos.poNumber sourcePos.clientGstin').lean() as any[]) {
    for (const sp of d.sourcePos ?? []) if (sp.poNumber && (sp.clientGstin || d.clientGstin)) poClient.set(sp.poNumber, sp.clientGstin || d.clientGstin)
    if (d.poNumber && d.clientGstin) poClient.set(d.poNumber, d.clientGstin)
  }
  for (const c of await Challan.find({ orgId }).select('poNumbers clientGstin').lean() as any[]) for (const p of c.poNumbers ?? []) poClient.set(p, c.clientGstin)
  for (const r of await GrnReceipt.find({ orgId }).select('poNumber clientGstin grns.parsedPoNumber').lean() as any[]) {
    poClient.set(r.poNumber, r.clientGstin); for (const g of r.grns ?? []) if (g.parsedPoNumber) poClient.set(g.parsedPoNumber, r.clientGstin)
  }
  const grnDocs = await GrnDocument.find({ orgId }).select('clientGstin poNumber parsedPoNumber lines.invoiceNo').lean() as any[]
  for (const d of grnDocs) for (const p of [d.poNumber, d.parsedPoNumber]) if (p) poClient.set(p, d.clientGstin)
  const knownPos = [...poClient.keys()]
  const resolvePo = (po: string | null): string | null => {
    if (!po) return null
    if (poClient.has(po)) return poClient.get(po)!
    const k = knownPos.find(k => poMatch(k, po))
    return k ? poClient.get(k)! : null
  }

  // MFlow's own invoices, prior imports, and what GRNs cite — all by (loose key).
  const mflowInv = await Invoice.find({ orgId }).select('invoiceNo clientGstin challanId poNumber').lean() as any[]
  const mflowByKey = new Map<string, any[]>()
  for (const i of mflowInv) { const k = looseInvoiceKey(i.invoiceNo); mflowByKey.set(k, [...(mflowByKey.get(k) ?? []), i]) }
  const importedRows = await ImportedInvoice.find({ orgId }).select('clientGstin looseKey removedAt removeReason').lean() as any[]
  const imported = new Set(importedRows.map(i => `${i.clientGstin}|${i.looseKey}`))
  const removed = new Map(importedRows.filter(i => i.removedAt).map(i => [`${i.clientGstin}|${i.looseKey}`, i]))
  const grnPos = new Map<string, Set<string>>()
  for (const d of grnDocs) for (const l of d.lines ?? []) if (l.invoiceNo) {
    for (const key of new Set([looseInvoiceKey(l.invoiceNo), normInvoiceNo(l.invoiceNo)])) {
      const k = `${d.clientGstin}|${key}`
      const s = grnPos.get(k) ?? new Set<string>(); const p = d.poNumber ?? d.parsedPoNumber; if (p) s.add(p); grnPos.set(k, s)
    }
  }

  const valid = sheet.filter(r => r.invoiceDate && r.total != null && r.total > 0)
  const inScope = valid.filter(r => r.invoiceDate! >= IMPORT_CUTOFF)

  // PO shape → client, learned from this file's rows MFlow could place (BLRPO###### → Moksh, …). Suggest only on a
  // clear majority; a person confirms every suggestion.
  const votes = new Map<string, Map<string, number>>()
  for (const r of inScope) { const g = resolvePo(r.poNumber); if (g && r.poNumber) { const m = votes.get(shapeOf(r.poNumber)) ?? new Map(); m.set(g, (m.get(g) ?? 0) + 1); votes.set(shapeOf(r.poNumber), m) } }
  const suggest = (po: string | null): string | null => {
    const m = po ? votes.get(shapeOf(po)) : null
    if (!m) return null
    const all = [...m.values()].reduce((s, n) => s + n, 0)
    const [g, n] = [...m.entries()].sort((a, b) => b[1] - a[1])[0]
    return n / all >= 0.8 ? g : null
  }
  const initialOf = (gstin: string, other?: string): string => {
    const letters = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, '')
    const a = letters(nameOf.get(gstin) ?? gstin), b = other ? letters(nameOf.get(other) ?? other) : ''
    return a[0] && a[0] !== b[0] ? a[0] : a.slice(0, 2) || 'X'
  }

  const clientOf = (r: SheetRow) => {
    const dec = decisions[String(r.sheetRow)] ?? {}
    const resolved = resolvePo(r.poNumber)
    const suggested = resolved ? null : suggest(r.poNumber)
    const chosen = dec.clientGstin && nameOf.has(dec.clientGstin) ? dec.clientGstin : null
    return { dec, resolved, suggested, chosen, clientGstin: chosen ?? resolved ?? suggested }
  }
  // Same client + same number is the same invoice only if the PO agrees too: the sheet and MFlow reused numbers
  // even within one client (sheet MS1253 Hyperpure PO 41693910007796 vs MFlow MS001253 Hyperpure PO 36025110004292).
  const sameNoOf = (r: SheetRow, clientGstin: string | null) => !clientGstin ? []
    : (mflowByKey.get(looseInvoiceKey(r.sheetInvoiceNo)) ?? []).filter(i => i.clientGstin === clientGstin && (!r.poNumber || !i.poNumber || poMatch(i.poNumber, r.poNumber)))
  // MS1245_FC on the PO MFlow invoiced as MS001245: an extra invoice raised outside MFlow, not a copy of MFlow's.
  const separateOf = (r: SheetRow, clientGstin: string | null) => {
    const sfx = invoiceSuffix(r.sheetInvoiceNo), sameNo = sameNoOf(r, clientGstin)
    return !!sfx && sameNo.length > 0 && sameNo.every(i => invoiceSuffix(i.invoiceNo) !== sfx)
  }
  const keyOf = (r: SheetRow) => importJoinKey(r.sheetInvoiceNo, separateOf(r, clientOf(r).clientGstin))
  const seen = new Map<string, number>()
  for (const r of inScope) { const k = keyOf(r); seen.set(k, (seen.get(k) ?? 0) + 1) }

  const rows: PlanRow[] = inScope.map(r => {
    const { dec, resolved, suggested, chosen, clientGstin } = clientOf(r)
    const issues: PlanRow['issues'] = []
    let decision: PlanRow['decision'] = 'import'
    if (!resolved) issues.push({ code: 'client_unresolved', detail: suggested ? `PO ${r.poNumber ?? '—'} isn't in MFlow; looks like ${nameOf.get(suggested)}` : `PO ${r.poNumber ?? '—'} isn't in MFlow; pick the client` })
    if (!clientGstin) decision = 'skip'
    const key = looseInvoiceKey(r.sheetInvoiceNo)
    const joinKey = keyOf(r)
    if ((seen.get(joinKey) ?? 0) > 1) { issues.push({ code: 'duplicate_in_sheet', detail: `${r.sheetInvoiceNo} appears more than once in the sheet` }); decision = 'skip' }

    let invoiceNo = r.sheetInvoiceNo
    const renames: PlanRow['renames'] = []
    if (clientGstin) {
      const mf = mflowByKey.get(key) ?? []
      const samePo = (i: any) => !r.poNumber || !i.poNumber || poMatch(i.poNumber, r.poNumber)
      const mine = mf.filter(i => i.clientGstin === clientGstin)
      const sameNo = sameNoOf(r, clientGstin)
      if (joinKey !== key) {
        // MS1245_FC on the PO MFlow invoiced as MS001245: an extra invoice raised outside MFlow, not a copy of MFlow's.
        issues.push({ code: 'separate_from_mflow', detail: `MFlow's ${sameNo.map(i => i.invoiceNo).join(', ')} is a different invoice on this PO — ${r.sheetInvoiceNo} gets its own row` })
      }
      else if (sameNo.length) { issues.push({ code: 'in_mflow', detail: `MFlow already has ${sameNo[0].invoiceNo} for this client and PO` }); decision = 'skip' }
      else if (mine.length) {
        // Same client, different PO: a different delivery under a reused number. The sheet's copy takes an `_S` suffix
        // (MFlow's own invoice keeps its number); the PO guard keeps their GRNs apart either way.
        invoiceNo = `${r.sheetInvoiceNo.replace(/_[A-Za-z]{1,3}$/, '').toUpperCase()}_S`
        issues.push({ code: 'number_reused', detail: `MFlow's ${mine.map(i => `${i.invoiceNo} (PO ${i.poNumber ?? '—'})`).join(', ')} is the same number for this client on a different PO — this one becomes ${invoiceNo}` })
      }
      const others = mf.filter(i => i.clientGstin !== clientGstin)
      if (others.length && !mine.length) {
        const base = r.sheetInvoiceNo.replace(/_[A-Za-z]{1,3}$/, '').toUpperCase()
        invoiceNo = `${base}_${initialOf(clientGstin, others[0].clientGstin)}`
        for (const o of others) if (!/_[A-Za-z]{1,3}$/.test(o.invoiceNo)) {
          renames.push({ invoiceId: String(o._id), challanId: o.challanId ? String(o.challanId) : null, from: o.invoiceNo, to: `${base}_${initialOf(o.clientGstin, clientGstin)}`, clientName: nameOf.get(o.clientGstin) ?? null })
        }
        issues.push({ code: 'number_clash', detail: `MFlow's ${others.map(o => `${o.invoiceNo} (${nameOf.get(o.clientGstin) ?? o.clientGstin})`).join(', ')} uses the same number — this one becomes ${invoiceNo}${renames.length ? `, MFlow's becomes ${renames.map(x => x.to).join(', ')}` : ''}` })
      }
      const gone = removed.get(`${clientGstin}|${joinKey}`)
      if (gone) { issues.push({ code: 'previously_removed', detail: `Removed from B2B Billing earlier${gone.removeReason ? ` ("${gone.removeReason}")` : ''} — restore it there to bring it back` }); decision = 'skip' }
      else if (imported.has(`${clientGstin}|${joinKey}`)) issues.push({ code: 'already_imported', detail: 'Imported before — payment details will be refreshed' })
      const gp = grnPos.get(`${clientGstin}|${joinKey}`)
      if (gp?.size && r.poNumber && ![...gp].some(p => poMatch(p, r.poNumber!))) issues.push({ code: 'grn_po_differs', detail: `The GRN citing this number is for PO ${[...gp].join(', ')}; the sheet says ${r.poNumber}` })
    }
    if (dec.skip === true) decision = 'skip'
    else if (dec.skip === false && clientGstin && !issues.some(i => i.code === 'previously_removed')) decision = 'import'

    const pay = paymentOf(r)
    return {
      sheetRow: r.sheetRow, sheetInvoiceNo: r.sheetInvoiceNo, invoiceNo, invoiceDate: r.invoiceDate!, poNumber: r.poNumber, total: r.total!,
      dispatchDate: r.dispatchDate ?? r.invoiceDate!, dispatchDateSource: r.dispatchDate ? 'sheet' : 'invoice_date',
      clientGstin, clientName: clientGstin ? nameOf.get(clientGstin) ?? null : null,
      clientSource: chosen ? 'chosen' : resolved ? 'mflow' : suggested ? 'suggested' : null,
      paid: pay.paid, receivedOn: r.receivedOn, receivedAmount: r.receivedAmount, outstanding: pay.outstanding, arStatus: pay.arStatus,
      issues, joinKey, decision, renames: decision === 'import' ? renames : [], raw: r,
    }
  })

  const issueCounts: Record<string, number> = {}
  for (const r of rows) for (const i of r.issues) issueCounts[i.code] = (issueCounts[i.code] ?? 0) + 1
  const imp = rows.filter(r => r.decision === 'import')
  return {
    rows, clients,
    summary: {
      parsed: sheet.length, beforeCutoff: valid.length - inScope.length, notAnInvoice: sheet.length - valid.length, inScope: rows.length,
      toImport: imp.length, toSkip: rows.length - imp.length,
      invoiced: Math.round(imp.reduce((s, r) => s + r.total, 0)), outstanding: Math.round(imp.filter(r => r.arStatus === 'open').reduce((s, r) => s + r.outstanding, 0)),
      issues: issueCounts,
    },
  }
}

// ---- commit -------------------------------------------------------------------------------------------------

// `pdfs` (the PDF import): sheetRow → that row's own PDF. Without it, every row came from the one sheet file.
export async function commitPlan(orgId: string, plan: Plan, dataBase64: string | null, by: { uid: string; name: string | null }, pdfs?: Map<number, { fileHash: string; fileUrl: string | null }>) {
  const sheetHash = dataBase64 ? crypto.createHash('sha256').update(Buffer.from(dataBase64, 'base64')).digest('hex') : null
  const from = pdfs ? 'the invoice PDF' : 'the invoice sheet'
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const defaults = { receivable: org?.settings?.defaultReceivableTermsDays ?? 0, payable: org?.settings?.defaultPayableTermsDays ?? 0 }
  const termsBy = new Map(((await ClientTerms.find({ orgId }).select('clientGstin clientName paymentTermsDays').lean()) as any[]).map(t => [String(t.clientGstin), t]))
  const out = { imported: 0, updated: 0, renamed: [] as string[], renameStale: [] as string[], receivablesOpen: 0, receivablesSettled: 0, receivablesKept: 0 }

  for (const r of plan.rows.filter(x => x.decision === 'import' && x.clientGstin)) {
    // Clash: give MFlow's own invoice its client suffix first — conditional on it still carrying the old number.
    for (const rn of r.renames) {
      const inv = await Invoice.findOneAndUpdate({ _id: rn.invoiceId, orgId, invoiceNo: rn.from }, { $set: { invoiceNo: rn.to } }).select('_id').lean()
      if (!inv) { out.renameStale.push(rn.from); continue }
      if (rn.challanId) await Challan.updateOne({ _id: rn.challanId, orgId, externalInvoiceNo: rn.from }, { $set: { externalInvoiceNo: rn.to } })
      out.renamed.push(`${rn.from} → ${rn.to}`)
    }
    const ct = termsBy.get(r.clientGstin!)
    const clientName = ct?.clientName ?? r.clientName
    const looseKey = r.joinKey
    const pdf = pdfs?.get(r.sheetRow)
    if (pdfs && !pdf) continue
    const prior = await ImportedInvoice.findOne({ orgId, clientGstin: r.clientGstin, looseKey }).select('_id').lean()
    const doc = await ImportedInvoice.findOneAndUpdate(
      { orgId, clientGstin: r.clientGstin, looseKey },
      { $set: {
          invoiceNo: r.invoiceNo, sheetInvoiceNo: r.sheetInvoiceNo, clientName, invoiceDate: r.invoiceDate, poNumber: r.poNumber,
          dispatchDate: r.dispatchDate, dispatchDateSource: r.dispatchDateSource,
          total: r.total, sheetGrnValue: r.raw.grnValue, outstanding: r.outstanding,
          ...(pdf ? { sheetRow: null, fileHash: pdf.fileHash, fileUrl: pdf.fileUrl, source: 'pdf' } : { sheetRow: r.sheetRow, fileHash: sheetHash }),
          payment: { receivedOn: r.raw.receivedOn, receivedAmount: r.raw.receivedAmount, pending: r.raw.pending, utr: r.raw.utr, txnId: r.raw.txnId, flag: r.raw.flag },
        },
        $setOnInsert: { orgId, ...(pdf ? {} : { source: 'sheet' }), importedBy: by.uid, importedByName: by.name, isTest: false } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    )
    if (prior) out.updated++; else out.imported++

    // Receivable. Never reopen or rewrite one a person settled in MFlow.
    const existing = await AccountEntry.findOne({ orgId, 'source.kind': 'imported_invoice', 'source.id': doc!._id }).select('status settledBy').lean() as any
    if (existing?.status === 'settled' && existing.settledBy !== IMPORT_UID) { out.receivablesKept++; continue }
    const issuedAt = new Date(`${r.invoiceDate}T00:00:00+05:30`)
    const termsDays = resolveTermsDays('receivable', ct?.paymentTermsDays, defaults)
    const settled = r.arStatus === 'settled'
    const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
    const note = !r.paid ? `From ${from}: no payment recorded.`
      : settled ? `From ${from}: ${inr(r.receivedAmount ?? 0)} received${r.receivedOn ? ` ${r.receivedOn}` : ''}${r.outstanding > 0 ? `; short ${inr(r.outstanding)} (≈${(r.outstanding / r.total * 100).toFixed(2)}%, likely TDS)` : ''}.`
      : `From ${from}: ${inr(r.receivedAmount ?? 0)} received${r.receivedOn ? ` ${r.receivedOn}` : ''}; ${inr(r.outstanding)} still owed.`
    await AccountEntry.findOneAndUpdate(
      { orgId, 'source.kind': 'imported_invoice', 'source.id': doc!._id },
      { $set: {
          orgId, type: 'receivable', party: { gstin: r.clientGstin, name: clientName },
          source: { kind: 'imported_invoice', id: doc!._id, ref: r.invoiceNo },
          amount: settled ? r.total : r.outstanding, issuedAt, termsDays, dueDate: dueFrom(issuedAt, termsDays),
          status: settled ? 'settled' : 'open', note,
          ...(settled ? { settledAt: new Date(), settledBy: IMPORT_UID } : { settledAt: null, settledBy: null }),
        },
        $setOnInsert: { createdBy: by.uid } },
      { upsert: true, setDefaultsOnInsert: true },
    )
    if (settled) out.receivablesSettled++; else out.receivablesOpen++
  }
  // GRN-recorded dispatches under these numbers take the sheet's invoice date (grnDispatchDate). Never fails the import.
  try {
    const rows = plan.rows.filter(x => x.decision === 'import' && x.clientGstin).map(x => ({ clientGstin: x.clientGstin!, invoiceNo: x.invoiceNo }))
    await redateGrnDispatchesForInvoices(orgId, rows)
  } catch (e) { console.error('[sheet import redate]', e) }
  return out
}
