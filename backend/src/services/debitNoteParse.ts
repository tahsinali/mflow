import Anthropic from '@anthropic-ai/sdk'
import { parseDdMmYyyy } from './channelSalesParse'
import { parsePackSize } from './skuDetermination'

// Parse a client's debit note ("Vendor Credits", Moksh/Zoho template) into the figures a credit note is
// raised from. Claude reads the PDF (D12: the template's font is offset-mapped, which silently breaks text
// extraction but not a renderer). Everything after the network call is PURE and unit-tested: the
// normaliser, the arithmetic check, and the trust decision. Samples + findings: spec §3 / §3a.

export interface ParsedDebitNoteLine { description: string; packSizeGrams: number | null; units: number; rate: number; amount: number }
export interface ParsedTaxRow { kind: 'cgst' | 'sgst' | 'igst'; rate: number; amount: number }
export interface ParsedAppliedBill { invoiceNo: string; billDate: Date | null; billAmount: number | null; amount: number }
export interface ParsedDebitNote {
  number: string | null
  date: Date | null
  referenceNumber: string | null
  discrepancyType: string | null
  grnNo: string | null
  poNo: string | null
  claimedInvoiceNo: string | null
  issuer: { name: string | null; gstin: string | null; address: string | null }
  recipient: { name: string | null; gstin: string | null }
  lines: ParsedDebitNoteLine[]
  taxRows: ParsedTaxRow[]
  taxable: number | null
  adjustment: number | null        // a printed "Adjustment" (rounding) row: FirstClub's ₹3,026.53 + 0.47 = ₹3,027
  total: number | null
  appliedBills: ParsedAppliedBill[]
  // Self-description, read off the document — the GRN path's "am I really a GRN" net uses the same field.
  documentKind: 'debit_note' | 'grn' | 'other'
}

const str = (v: any): string | null => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : null
// Amounts print with Indian grouping ("2,310.00") — tolerate it whether Claude kept it or not.
const num = (v: any): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const n = Number(v.replace(/[₹,\s]/g, ''))
  return v.trim() && Number.isFinite(n) ? n : null
}
const day = (v: any): Date | null => { const s = str(v); return s ? parseDdMmYyyy(s) : null }
const r2 = (n: number) => Math.round(n * 100) / 100
// A debit note with no tax rows is a non-GST one: FirstClub's monthly promotion discount (2026-11-28). It names no
// PO or invoice; the human says which invoice the deduction came off, and we answer with a non-GST credit note.
export const isNonGst = (p: Pick<ParsedDebitNote, 'taxRows'>) => !p.taxRows.length

// Pure: shape + clean whatever Claude returned.
export function normalizeParsedDebitNote(raw: any): ParsedDebitNote {
  const lines: ParsedDebitNoteLine[] = (Array.isArray(raw?.lines) ? raw.lines : [])
    .map((l: any) => ({ description: str(l?.description) ?? '', units: num(l?.qty), rate: num(l?.rate), amount: num(l?.amount) }))
    // Finding 4: the template pads the SKU family with qty-0 lines. They are not credited — drop them.
    .filter((l: any) => l.description && l.units != null && l.rate != null && l.amount != null && l.units !== 0)
    .map((l: any) => ({ ...l, packSizeGrams: parsePackSize(l.description).grams }))

  const taxRows: ParsedTaxRow[] = (Array.isArray(raw?.taxRows) ? raw.taxRows : [])
    .map((t: any) => ({ kind: String(t?.kind ?? '').toLowerCase(), rate: num(t?.rate), amount: num(t?.amount) }))
    .filter((t: any) => ['cgst', 'sgst', 'igst'].includes(t.kind) && t.rate != null && t.amount != null)
    // Finding 6: "CGST0-Reform (0%) 0.00" rows sit beside the real ones. Drop zero-rate zero-amount noise.
    .filter((t: any) => !(t.rate === 0 && t.amount === 0))

  const appliedBills: ParsedAppliedBill[] = (Array.isArray(raw?.appliedBills) ? raw.appliedBills : [])
    .map((b: any) => ({ invoiceNo: str(b?.billNo) ?? '', billDate: day(b?.billDate), billAmount: num(b?.billAmount), amount: num(b?.paymentAmount) }))
    .filter((b: any) => b.invoiceNo && b.amount != null)

  const kind = String(raw?.documentKind ?? '').toLowerCase()
  return {
    number: str(raw?.noteNumber),
    date: day(raw?.date),
    referenceNumber: str(raw?.referenceNumber),
    discrepancyType: str(raw?.discrepancyType),   // Finding 5: often absent — never required
    grnNo: str(raw?.grnNo),
    poNo: str(raw?.poNo),
    claimedInvoiceNo: str(raw?.invoiceNo),          // Finding 3: usually blank
    issuer: { name: str(raw?.issuer?.name), gstin: str(raw?.issuer?.gstin)?.toUpperCase() ?? null, address: str(raw?.issuer?.address) },
    recipient: { name: str(raw?.recipient?.name), gstin: str(raw?.recipient?.gstin)?.toUpperCase() ?? null },
    lines,
    taxRows,
    taxable: num(raw?.subTotal),
    adjustment: num(raw?.adjustment),
    total: num(raw?.total),
    appliedBills,
    documentKind: kind === 'debit_note' || kind === 'grn' ? kind : 'other',
  }
}

// Pure: do the parsed figures add up? A credit note copies these numbers verbatim (D6), so a misread digit
// would be issued as a GST document — the arithmetic is the only proof the read is faithful. Each line is
// qty × rate rounded (rate truncates on print, so ±0.01/unit slack), Σ lines = sub total, sub total + Σ tax =
// total, and Σ applied = total. All tolerances are a paisa, scaled where the print truncates.
export function debitNoteArithmeticErrors(p: ParsedDebitNote): string[] {
  const errs: string[] = []
  if (!p.lines.length) errs.push('no_lines')
  for (const l of p.lines) {
    if (l.units < 0 || l.amount < 0) errs.push(`negative_line:${l.description}`)
    if (Math.abs(l.units * l.rate - l.amount) > 0.01 + Math.abs(l.units) * 0.0001) errs.push(`line_math:${l.description}`)
  }
  if (p.taxable == null) errs.push('no_subtotal')
  else if (Math.abs(r2(p.lines.reduce((s, l) => s + l.amount, 0)) - p.taxable) > 0.01) errs.push('lines_vs_subtotal')
  if (p.total == null) errs.push('no_total')
  else if (p.taxable != null && Math.abs(r2(p.taxable + p.taxRows.reduce((s, t) => s + t.amount, 0) + (p.adjustment ?? 0)) - p.total) > 0.01) errs.push('tax_vs_total')
  // No tax at all is a non-GST note (FirstClub's promotions) — but only a real one: its total must be its sub total
  // give or take a rounding adjustment. A GST note whose tax rows were misread fails tax_vs_total above anyway.
  if (!p.taxRows.length && Math.abs(p.adjustment ?? 0) > 1) errs.push('no_tax_rows')
  // A credit note must carry ONE rate of tax per supply; mixed CGST/SGST vs IGST would be a misread.
  const kinds = new Set(p.taxRows.map(t => t.kind))
  if (kinds.has('igst') && (kinds.has('cgst') || kinds.has('sgst'))) errs.push('mixed_tax_mode')
  if (p.appliedBills.length && p.total != null && Math.abs(r2(p.appliedBills.reduce((s, b) => s + b.amount, 0)) - p.total) > 0.01) errs.push('applied_vs_total')
  return errs
}

// Parse a debit-note PDF by handing it straight to Claude. Same model + settings as parseGrnPdf (money-
// critical tabular read, thinking off so it cannot eat the JSON's token budget).
export async function parseDebitNotePdf(base64Pdf: string): Promise<ParsedDebitNote> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `This should be a DEBIT NOTE / "Vendor Credits" document raised by a customer against its supplier. Extract it. Return ONLY a JSON object, no prose:
{"documentKind": "debit_note"|"grn"|"other",   // what this document actually IS
 "noteNumber": string|null,          // the debit note / "Note#" number, e.g. "MBF-DN787921"
 "date": "DD-MM-YYYY"|null,          // the note's own date
 "referenceNumber": string|null,
 "discrepancyType": string|null,     // e.g. "QDN"; null if the field is not printed
 "issuer": {"name": string|null, "gstin": string|null, "address": string|null},   // the company that RAISED the note (top-left letterhead); address as printed, lines joined with ", "
 "recipient": {"name": string|null, "gstin": string|null},                        // the "Vendor Address" party the note is raised AGAINST
 "lines": [{"description": string, "qty": number, "rate": number, "amount": number}],   // EVERY item row, including rows whose qty is 0; rate with ALL printed decimals (a rate may wrap onto a second line, e.g. "253.3714" then "3" = 253.37143)
 "subTotal": number|null,
 "adjustment": number|null,          // an "Adjustment" (rounding) row in the totals block, signed; null if absent
 "taxRows": [{"kind": "cgst"|"sgst"|"igst", "rate": number, "amount": number}],   // EVERY tax row in the totals block, including 0% rows; rate is the percent in brackets
 "total": number|null,
 "grnNo": string|null, "poNo": string|null,
 "invoiceNo": string|null,           // the "Invoice No" in the Notes block; null if blank
 "appliedBills": [{"billDate": "DD-MM-YYYY", "billNo": string, "billAmount": number, "paymentAmount": number}]}   // the "Credits Applied Bills" table
Numbers are plain numbers without currency symbols or thousands separators. If a field is absent or blank, use null.`

  const resp = await client.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 4096,
    thinking: { type: 'disabled' },
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
        { type: 'text', text: instruction },
      ],
    }],
  })

  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  return normalizeParsedDebitNote(JSON.parse(json))
}
