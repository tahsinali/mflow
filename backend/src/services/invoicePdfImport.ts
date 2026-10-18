import Anthropic from '@anthropic-ai/sdk'
import { normGrnDate, normMoney } from './grnParse'
import type { SheetRow } from './invoiceSheetImport'

// One of OUR tax invoices, raised outside MFlow, uploaded as its PDF on B2B Billing (alongside the sheet .xlsx import).
// The PDF is read into the same row shape as a sheet row, so preview, client resolution, number-reuse renames, the
// ImportedInvoice write and the receivable are exactly the sheet import's. A PDF records no payment: it imports unpaid.

export interface ParsedOurInvoice {
  documentKind: 'tax_invoice' | 'other'
  invoiceNo: string | null; invoiceDate: string | null; dispatchDate: string | null   // YYYY-MM-DD
  poNumber: string | null; total: number | null                                      // ₹ incl GST
  seller: { name: string | null; gstin: string | null }; buyer: { name: string | null; gstin: string | null }
}

const s = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : null
const gstin = (v: unknown): string | null => { const t = s(v)?.toUpperCase().replace(/\s/g, '') ?? null; return t && /^[0-9A-Z]{15}$/.test(t) ? t : null }

// Pure: shape + clean whatever Claude returned.
export function normalizeOurInvoice(raw: any): ParsedOurInvoice {
  const total = normMoney(raw?.grandTotal ?? raw?.total)
  return {
    documentKind: String(raw?.documentKind ?? '').toLowerCase() === 'tax_invoice' ? 'tax_invoice' : 'other',
    invoiceNo: s(raw?.invoiceNo), invoiceDate: normGrnDate(raw?.invoiceDate), dispatchDate: normGrnDate(raw?.dispatchDate),
    poNumber: s(raw?.poNumber)?.replace(/^(PO|P\.O\.)\s*(NO\.?|NUMBER)?\s*[:#-]?\s*/i, '') || null,
    total: total != null && total > 0 ? Math.round(total * 100) / 100 : null,
    seller: { name: s(raw?.seller?.name), gstin: gstin(raw?.seller?.gstin) },
    buyer: { name: s(raw?.buyer?.name), gstin: gstin(raw?.buyer?.gstin) },
  }
}

export type PdfIssue = 'not_an_invoice' | 'not_our_invoice' | 'unreadable'
// Why this PDF can't become a row, or null. Ours = the seller GSTIN is the org's own (when both are known).
export function pdfIssue(p: ParsedOurInvoice, orgGstin: string | null): PdfIssue | null {
  if (p.documentKind !== 'tax_invoice') return 'not_an_invoice'
  if (orgGstin && p.seller.gstin && p.seller.gstin !== orgGstin.toUpperCase()) return 'not_our_invoice'
  if (!p.invoiceNo || !p.invoiceDate || p.total == null) return 'unreadable'
  return null
}

// The PDF as a sheet row. No payment columns: a PDF says nothing about money received.
export function toSheetRow(p: ParsedOurInvoice, sheetRow: number): SheetRow {
  return {
    sheetRow, sheetInvoiceNo: p.invoiceNo!, invoiceDate: p.invoiceDate, dispatchDate: p.dispatchDate, poNumber: p.poNumber,
    total: p.total, grnValue: null, receivedOn: null, receivedAmount: null, pending: null, utr: null, txnId: null, flag: null,
  }
}

export async function parseOurInvoicePdf(base64Pdf: string): Promise<ParsedOurInvoice> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const instruction = `This should be a GST tax invoice raised by a supplier (the seller) to a business client (the buyer). Return ONLY a JSON object, no prose:
{"documentKind": "tax_invoice"|"other",  // "other" for a GRN, purchase order, debit/credit note, delivery challan, proof of delivery, etc.
 "invoiceNo": string|null,     // the invoice number exactly as printed
 "invoiceDate": string|null,   // the invoice date exactly as printed
 "dispatchDate": string|null,  // the dispatch / e-way bill / shipping date exactly as printed, only if one is printed separately
 "poNumber": string|null,      // the buyer's purchase-order number (PO No. / Buyer's Order No.), exactly as printed, without a "PO" label
 "grandTotal": number|null,    // the invoice grand total INCLUDING GST (the final amount payable), in rupees
 "seller": {"name": string|null, "gstin": string|null},   // who issued the invoice
 "buyer": {"name": string|null, "gstin": string|null}}    // who is billed (Bill To / Buyer), NOT the ship-to address if different
Dates on these documents are day-first (DD/MM/YYYY). Copy values exactly; never compute a value that isn't printed.`
  const resp = await client.messages.create({
    // Same model as the GRN reader: this writes money owed, and the totals sit in dense tables.
    model: 'claude-sonnet-5', max_tokens: 2000, thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
      { type: 'text', text: instruction },
    ] }],
  })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  return normalizeOurInvoice(JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)))
}
