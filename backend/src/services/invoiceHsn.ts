import Invoice from '../models/Invoice'
import ImportedInvoice from '../models/ImportedInvoice'
import GrnDocument from '../models/GrnDocument'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import { looseInvoiceKey, normInvoiceNo } from './grnParse'
import { gstMatrix } from './invoicePdf'

// One row per invoice × HSN × GST rate — the shape GSTR-1's HSN summary and a CA's tax working want.
// The tax adds up to the invoice EXACTLY: the invoice taxes each rate band once (gstMatrix), so each HSN's share is
// its own rounded tax with the band's rounding difference (a paisa or two) put on its largest HSN. CGST is half the
// tax rounded and SGST the rest, so the two halves always sum to the tax (the printed invoice shows both halves
// equal, which can be a paisa over).
export interface InvoiceHsnRow {
  invoiceId: string
  invoiceNo: string
  invoiceDate: string        // IST YYYY-MM-DD
  poNumber: string | null
  customer: string | null
  clientGstin: string | null
  placeOfSupply: string | null
  gstMode: 'intra' | 'inter'
  hsn: string | null
  gstRate: number
  quantity: number
  taxable: number
  cgst: number
  sgst: number
  igst: number
  tax: number
  total: number
}

const istDay = (d: Date | string) => new Date(new Date(d).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)
const round2 = (n: number) => Math.round(n * 100) / 100

export async function invoiceHsnRows(orgId: string, ids: string[]): Promise<InvoiceHsnRow[]> {
  const invs = await Invoice.find({ orgId, _id: { $in: ids } }).lean() as any[]
  const out: InvoiceHsnRow[] = []
  for (const inv of invs) {
    const mode: 'intra' | 'inter' = inv.gstMode === 'inter' ? 'inter' : 'intra'
    const all = (inv.lines ?? []) as any[]
    for (const band of gstMatrix(all, mode)) {
      const inBand = all.filter(l => Number(l.gstRate) === band.band)
      if (!inBand.length) continue
      const byHsn = new Map<string, any[]>()
      for (const l of inBand) {
        // Spaces only ("0910 9990" is 09109990); anything else is reported exactly as the invoice printed it.
        const k = String(l.hsn ?? '').replace(/\s+/g, '')
        byHsn.set(k, [...(byHsn.get(k) ?? []), l])
      }
      const groups = [...byHsn].map(([hsn, ls]) => {
        const taxable = round2(ls.reduce((s, l) => s + (Number(l.totalTaxableValue) || 0), 0))
        return { hsn, quantity: ls.reduce((s, l) => s + (Number(l.quantity) || 0), 0), taxable, tax: round2(taxable * band.band / 100) }
      })
      const diff = round2(band.tax - groups.reduce((s, g) => s + g.tax, 0))
      if (diff) {
        const largest = groups.reduce((m, g) => (g.taxable > m.taxable ? g : m))
        largest.tax = round2(largest.tax + diff)
      }
      for (const g of groups) {
        const cgst = mode === 'intra' ? round2(g.tax / 2) : 0
        out.push({
          invoiceId: String(inv._id), invoiceNo: inv.invoiceNo, invoiceDate: istDay(inv.invoiceDate),
          poNumber: inv.poNumber ?? null, customer: inv.buyer?.name ?? null, clientGstin: inv.clientGstin ?? inv.buyer?.gstin ?? null,
          placeOfSupply: inv.placeOfSupply ?? null, gstMode: mode,
          hsn: g.hsn || null, gstRate: band.band, quantity: g.quantity, taxable: g.taxable,
          cgst, sgst: mode === 'intra' ? round2(g.tax - cgst) : 0, igst: mode === 'inter' ? g.tax : 0,
          tax: g.tax, total: round2(g.taxable + g.tax),
        })
      }
    }
  }
  return out.sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNo.localeCompare(b.invoiceNo)
    || String(a.hsn).localeCompare(String(b.hsn)) || a.gstRate - b.gstRate)
}

// Units on invoices made outside MFlow (the old sheet), which carry only a total. Taken from MFlow's own record of the
// same invoice: the dispatch carrying its number (what shipped = what was billed), else the client's GRN lines citing
// it or attached to it (what was RECEIVED, so a short delivery reads short). A dispatch MFlow built from GRNs
// (GRNDISP-*) can carry a whole PO under one invoice number, so it is skipped and the GRN answers instead.
export interface SheetInvoiceQty { quantity: number; from: 'dispatch' | 'grn' }

export async function sheetInvoiceQuantities(orgId: string, ids: string[]): Promise<Record<string, SheetInvoiceQty>> {
  const imps = await ImportedInvoice.find({ orgId, _id: { $in: ids } }).select('clientGstin looseKey invoiceNo').lean() as any[]
  if (!imps.length) return {}
  const gstins = [...new Set(imps.map(i => String(i.clientGstin)))]
  const byKey = new Map(imps.map(i => [`${i.clientGstin}|${i.looseKey}`, String(i._id)]))
  const keysOfField = (field: unknown): string[] =>
    [String(field ?? ''), ...String(field ?? '').split(/[\s,;|&]+|\.(?=\s|$)/)].map(t => looseInvoiceKey(t)).filter(k => /\d/.test(k))
  const strictKey = (no: unknown) => normInvoiceNo(String(no ?? ''))
  const matchImp = (gstin: string, no: unknown): string | null => {
    for (const k of [strictKey(no), ...keysOfField(no)]) { const id = byKey.get(`${gstin}|${k}`); if (id) return id }
    return null
  }

  const out: Record<string, SheetInvoiceQty> = {}
  const challans = await Challan.find({ orgId, clientGstin: { $in: gstins }, isTest: { $ne: true }, status: { $in: [...DISPATCHED_STATUSES] } })
    .select('clientGstin challanNo invoiceNo externalInvoiceNo lines.dispatchedUnits').lean() as any[]
  for (const c of challans) {
    if (String(c.challanNo ?? '').startsWith('GRNDISP-')) continue
    const id = matchImp(c.clientGstin, c.externalInvoiceNo) ?? matchImp(c.clientGstin, c.invoiceNo)
    if (!id) continue
    const units = (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0), 0)
    out[id] = { quantity: (out[id]?.quantity ?? 0) + units, from: 'dispatch' }
  }

  const docs = await GrnDocument.find({ orgId, clientGstin: { $in: gstins }, isTest: { $ne: true }, removedAt: null })
    .select('clientGstin grnNumber fileHash importedInvoiceIds lines.invoiceNo lines.qty').lean() as any[]
  const seen = new Set<string>()   // the same GRN filed twice (email + upload) counts once
  const fromGrn: Record<string, number> = {}
  for (const d of docs) {
    const dedupe = `${d.clientGstin}|${d.grnNumber ?? d.fileHash}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    const pinned = ((d.importedInvoiceIds ?? []) as any[]).map(String).filter(id => imps.some(i => String(i._id) === id))
    for (const l of d.lines ?? []) {
      const id = matchImp(d.clientGstin, l.invoiceNo) ?? (pinned.length === 1 && !l.invoiceNo ? pinned[0] : null)
      if (id && !out[id]) fromGrn[id] = (fromGrn[id] ?? 0) + (Number(l.qty) || 0)
    }
  }
  for (const [id, q] of Object.entries(fromGrn)) if (!out[id]) out[id] = { quantity: q, from: 'grn' }
  return out
}
