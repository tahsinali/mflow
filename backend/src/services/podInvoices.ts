import Invoice from '../models/Invoice'
import ImportedInvoice from '../models/ImportedInvoice'
import { looseInvoiceKey, type ParsedGrn } from './grnParse'
import { poNumbersMatch } from './grnMatch'

// Hyperpure / Blinkit ("partnersbiz") GRN emails carry an Excel GRN report with no invoice number, GRN number or
// dates, plus a zip of PDFs. In the zip, each delivery's Proof of Delivery is named `<PO>_<our invoice no>.pdf`
// ("36023910006496_MS001260.pdf") — the only place the email ties a PO to our invoice. Reading the zip's file
// NAMES is enough: no decompression, no PDF parsing.

// Names of the files in a zip, from its central directory (no extraction). Throws on something that isn't a zip.
export function zipEntryNames(buf: Buffer): string[] {
  let eocd = -1
  for (let i = buf.length - 22, min = Math.max(0, buf.length - 0xffff - 22); i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not_a_zip')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const names: string[] = []
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32)
    names.push(buf.toString('utf8', p + 46, p + 46 + nameLen))
    p += 46 + nameLen + extraLen + commentLen
  }
  return names
}

// PO → our invoice number(s), from Proof-of-Delivery file names. A PO delivered in two trips has two.
export function podInvoicesFromNames(names: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const full of names) {
    const m = /^(\d{8,20})_([A-Za-z][A-Za-z0-9/_-]*\d)\.pdf$/i.exec(full.split('/').pop() ?? '')
    if (!m) continue
    const [, po, inv] = m
    if (!(out.get(po) ?? []).includes(inv)) out.set(po, [...(out.get(po) ?? []), inv])
  }
  return out
}

const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)

// The date of one of OUR invoices — MFlow's own (exact number), else one imported from the old sheet — and only when
// it is for this PO: the sheet and MFlow reused numbers, so a number alone can name another delivery. null when unknown.
export async function ourInvoiceDate(orgId: string, invoiceNo: string, po?: string | null): Promise<string | null> {
  const poOk = (p?: string | null) => !po || !p || poNumbersMatch(p, po) || poNumbersMatch(p.replace(/^PO-?/i, ''), po)
  const inv = await Invoice.findOne({ orgId, invoiceNo }).select('invoiceDate poNumber').lean() as any
  if (inv?.invoiceDate && poOk(inv.poNumber)) return istDay(new Date(inv.invoiceDate))
  const imps = (await ImportedInvoice.find({ orgId, looseKey: looseInvoiceKey(invoiceNo), removedAt: null }).select('invoiceDate poNumber').limit(5).lean() as any[]).filter(i => poOk(i.poNumber))
  return imps.length === 1 ? imps[0].invoiceDate : null
}

// Give a parsed per-PO GRN the invoice number(s) its zip names for that PO, and date its lines by that invoice. When
// the PO was delivered on one invoice every line belongs to it; with several, only the GRN-level list is set and the
// receipt attribution (qty fit) splits them. `fallbackDay` dates the GRN when nothing better is known (the day the
// email came in) — never left undated.
export async function applyPodInvoices(orgId: string, parsed: ParsedGrn, pods: Map<string, string[]>, fallbackDay: string): Promise<void> {
  const invs = parsed.poNumber ? pods.get(parsed.poNumber) ?? [] : []
  if (invs.length) parsed.invoiceNos = [...new Set([...(parsed.invoiceNos ?? []), ...invs])]
  if (invs.length === 1) {
    const day = await ourInvoiceDate(orgId, invs[0], parsed.poNumber)
    for (const l of parsed.lines) {
      if (!l.invoiceNo) l.invoiceNo = invs[0]
      if (!l.invoiceDate && day && l.invoiceNo === invs[0]) l.invoiceDate = day
    }
  }
  if (!parsed.grnDate) parsed.grnDate = fallbackDay
}
