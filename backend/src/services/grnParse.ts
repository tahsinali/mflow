import Anthropic from '@anthropic-ai/sdk'

// Billing fields (spec 2026-10-08-b2b-billing-grn-source-of-truth.md): the GRN is self-contained — each line names
// the invoice it receipts, that invoice's date, and the ex-GST unit rate + GST % the client pays. They are set only
// when the document prints them, so the reconciliation path (which reads clientSku/qty only) is unchanged.
export interface ParsedGrnLine {
  clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null
  invoiceNo?: string | null; invoiceDate?: string | null   // IST calendar day, YYYY-MM-DD
  unitRate?: number | null; gstRate?: number | null; lineAmount?: number | null   // ex-GST ₹/unit · % · printed GST-incl line total
}
// priorityPoRef: an optional higher-priority PO reference the matcher should try BEFORE `poNumber`. The
// document's own `poNumber` can be the CLIENT's internal PO (not one we key on) while OUR PO number is
// cited elsewhere — e.g. in the covering email's order name "…Po(139015)". The inbound pipeline mines that
// from the email text and sets it here; the PDF/xlsx parsers never populate it. See `poCandidates`.
// invoiceNos: OUR invoice number(s) as the client printed them on the GRN copy (the ones we sent them) — used
// to attribute the GRN to its challan(s) when a PO ships on several (services/invoiceAttribution.ts). A GRN
// can receipt more than one dispatch, so it can cite more than one invoice.
// documentKind: what the document says it IS. A client debit note ("Vendor Credits") parsed as a GRN would write
// phantom received quantities into GrnReceipt — corrupting the very shortage a credit note is checked against —
// so both GRN paths refuse anything that self-describes as a debit note. Absent ⇒ treated as a GRN.
export interface ParsedGrn { documentKind?: 'grn' | 'debit_note' | 'other'; poNumber?: string | null; invoiceNos?: string[]; priorityPoRef?: string | null; client: { name: string | null; gstin: string | null }; lines: ParsedGrnLine[]; grnNumber?: string | null; grnDate?: string | null }

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const ymd = (y: number, m: number, d: number): string | null => {
  if (y < 100) y += 2000
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null   // 31/02 etc.
  return dt.toISOString().slice(0, 10)
}

// A printed date → YYYY-MM-DD, or null. Indian documents print day-first, so 05/09/2026 is 5 Sep, never May 9.
// Accepts ISO (an Excel date cell surfaces as an ISO string at UTC midnight — its date part IS the printed day),
// DD/MM/YYYY with / - . separators (2-digit years → 20xx), and month names (12-Sep-2026, 12 Sep 26, Sep 12, 2026).
export function normGrnDate(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : raw instanceof Date ? raw.toISOString() : ''
  if (!s) return null
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) return ymd(+m[1], +m[2], +m[3])
  m = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})\b/)
  if (m) return ymd(+m[3], +m[2], +m[1])
  m = s.match(/^(\d{1,2})[\s\-/.]*([A-Za-z]{3})[A-Za-z]*[\s\-/.,]*(\d{2}|\d{4})\b/)
  if (m && MONTHS.includes(m[2].toUpperCase())) return ymd(+m[3], MONTHS.indexOf(m[2].toUpperCase()) + 1, +m[1])
  m = s.match(/^([A-Za-z]{3})[A-Za-z]*[\s\-/.]*(\d{1,2}),?[\s\-/.]*(\d{2}|\d{4})\b/)
  if (m && MONTHS.includes(m[1].toUpperCase())) return ymd(+m[3], MONTHS.indexOf(m[1].toUpperCase()) + 1, +m[2])
  return null
}

// A printed money/percent figure → number, or null ("₹1,234.50", "5%", "1234.5").
export function normMoney(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw !== 'string') return null
  const t = raw.replace(/[^0-9.\-]/g, '')
  if (!t || !/\d/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

const r2 = (n: number) => Math.round(n * 100) / 100

// The billing fields of one raw line, only those actually present (absent ⇒ key omitted). GST % is derived from a
// printed GST amount when the rate itself isn't shown.
function billingFields(l: any, headerInvoiceNo: string | null): Partial<ParsedGrnLine> {
  const out: Partial<ParsedGrnLine> = {}
  const inv = typeof l.invoiceNo === 'string' || typeof l.invoiceNo === 'number' ? String(l.invoiceNo).trim() : ''
  if (inv) out.invoiceNo = inv
  else if (headerInvoiceNo) out.invoiceNo = headerInvoiceNo
  const d = normGrnDate(l.invoiceDate)
  if (d) out.invoiceDate = d
  const rate = normMoney(l.unitRate)
  if (rate != null && rate > 0) out.unitRate = rate
  let gst = normMoney(l.gstRate)
  const gstAmt = normMoney(l.gstAmount)
  const qty = Number(l.receivedQty)
  if (gst == null && gstAmt != null && rate && qty > 0) gst = r2(gstAmt / (qty * rate) * 100)
  if (gst != null && gst >= 0 && gst <= 40) out.gstRate = gst
  // A printed 0.00 is a real total — a line accepted at zero (all units rejected) — not a missing one. Dropping it
  // let the value fall back to qty × rate and count rejected stock (FirstClub GRN 1000018359, 2026-11-06).
  const amt = normMoney(l.lineAmount)
  if (amt != null && amt >= 0) out.lineAmount = amt
  return out
}

// Matching key for invoice numbers: upper-case, every non-alphanumeric stripped, so MS/0412 ≡ MS-0412 ≡
// "ms 0412". A letter O inside the trailing number is read as zero — the GRN reader returns "MSO620" for
// MS0620 off real client PDFs. Compare with this; always STORE what was printed.
export function normInvoiceNo(s: string | null | undefined): string {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    .replace(/[O0-9]+$/, tail => /\d/.test(tail) ? tail.replace(/O/g, '0') : tail)
}

// Looser key for matching WITHIN ONE CLIENT: zero padding and a client suffix don't count, so MS001233 ≡ MS1233 ≡
// MS1233_F. MFlow's own numbering (MS001233…) restarted on numbers the old invoice sheet had already used, and a
// clash is told apart by a client suffix (MS1233_F FirstClub, MS1233_M Moksh) — so never compare these across
// clients. Spec 2026-10-18-imported-invoices-from-sheet.md.
export function looseInvoiceKey(s: string | null | undefined): string {
  return normInvoiceNo(String(s ?? '').trim().replace(/_[A-Za-z]{1,3}$/, '')).replace(/^([A-Z]+)0+(?=\d)/, '$1')
}

// The client suffix on a number (MS1245_FC → 'FC'), or null.
export function invoiceSuffix(s: string | null | undefined): string | null {
  const m = String(s ?? '').trim().match(/_([A-Za-z]{1,3})$/)
  return m ? m[1].toUpperCase() : null
}

// The join key an imported invoice is filed under. Normally the loose key, so the sheet's MS1233 meets MFlow's
// MS001233. But a suffixed number (MS1245_FC) for a client and PO where MFlow already issued that number unsuffixed
// (MS001245) is a separate invoice raised outside MFlow on top of MFlow's — it keeps its suffix in the key
// (MS1245FC) so B2B Billing gives it its own row and its own GRN.
export function importJoinKey(invoiceNo: string, separate: boolean): string {
  return separate ? normInvoiceNo(invoiceNo) : looseInvoiceKey(invoiceNo)
}

// Every matching key an invoice-number FIELD answers to. Operators have typed a whole batch into one challan's
// field ("ms0619 ms0620 ms0621", "Ms0652. MS0653.") when one truck carried several POs, so the field is split
// on spaces/commas/semicolons/trailing dots into separate numbers (tokens without a digit dropped), plus the
// whole field as one key so "MS 0412" still matches MS0412.
export function invoiceNoKeys(field: string | null | undefined): Set<string> {
  const keys = new Set<string>()
  const whole = normInvoiceNo(field)
  if (whole) keys.add(whole)
  for (const tok of String(field ?? '').split(/[\s,;|&]+|\.(?=\s|$)/)) {
    const k = normInvoiceNo(tok)
    if (k && /\d/.test(k)) keys.add(k)
  }
  return keys
}

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
export function normalizeParsedGrn(raw: any): ParsedGrn {
  const poRaw = raw?.poNumber
  const poNumber = typeof poRaw === 'string' && poRaw.trim() ? poRaw.trim() : null
  // Accept an array or a lone value; keep printed forms, drop blanks and normalised duplicates.
  const invRaw = raw?.invoiceNos ?? raw?.invoiceNo
  const seen = new Set<string>()
  const invoiceNos = (Array.isArray(invRaw) ? invRaw : invRaw == null ? [] : [invRaw])
    .filter((v: any) => typeof v === 'string' || typeof v === 'number')
    .map((v: any) => String(v).trim())
    .filter((v: string) => { const k = normInvoiceNo(v); if (!k || seen.has(k)) return false; seen.add(k); return true })
  const nameRaw = raw?.client?.name
  const gstinRaw = raw?.client?.gstin
  const client = {
    name: typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : null,
    gstin: typeof gstinRaw === 'string' && gstinRaw.trim() ? gstinRaw.trim() : null,
  }
  // A GRN that cites exactly one invoice at the header applies it to every line that doesn't name its own.
  const headerInvoiceNo = invoiceNos.length === 1 ? invoiceNos[0] : null
  const lines: ParsedGrnLine[] = (raw?.lines ?? [])
    .filter((l: any) => l && l.clientSku && Number.isFinite(l.receivedQty))
    .map((l: any) => ({
      clientSku: String(l.clientSku), batchCode: l.batchCode ?? null,
      receivedQty: Number(l.receivedQty),
      damagedQty: Number.isFinite(l.damagedQty) ? Number(l.damagedQty) : null,
      rejectedQty: Number.isFinite(l.rejectedQty) ? Number(l.rejectedQty) : null,
      ...billingFields(l, headerInvoiceNo),
    }))
  // Line-level invoice numbers are invoices this GRN receipts too — fold them into invoiceNos (attribution reads it).
  for (const l of lines) {
    const k = normInvoiceNo(l.invoiceNo)
    if (k && !seen.has(k)) { seen.add(k); invoiceNos.push(l.invoiceNo!) }
  }
  const kindRaw = String(raw?.documentKind ?? 'grn').toLowerCase()
  const documentKind = kindRaw === 'debit_note' || kindRaw === 'other' ? kindRaw : 'grn'
  const out: ParsedGrn = { documentKind, poNumber, invoiceNos, client, lines }
  const grnNo = typeof raw?.grnNumber === 'string' || typeof raw?.grnNumber === 'number' ? String(raw.grnNumber).trim() : ''
  if (grnNo) out.grnNumber = grnNo
  const grnDate = normGrnDate(raw?.grnDate)
  if (grnDate) out.grnDate = grnDate
  return out
}

// Parse a client GRN PDF into received quantities + PO + client by handing the PDF straight to Claude.
export async function parseGrnPdf(base64Pdf: string): Promise<ParsedGrn> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this Goods Receipt Note (GRN). Return ONLY a JSON object, no prose:
{"documentKind": "grn"|"debit_note"|"other",   // "debit_note" for a debit note / vendor credit / credit note; "grn" for a goods receipt
 "poNumber": string|null,            // the purchase-order number this GRN references, if shown
 "invoiceNos": [string],             // the SUPPLIER's (vendor's) invoice number(s) this GRN receipts, exactly as printed — NOT the GRN/ASN/receipt number; [] if none shown
 "grnNumber": string|null,           // the GRN / goods-receipt number printed on this document (NOT an invoice or PO number)
 "grnDate": string|null,             // the GRN / receipt date, exactly as printed
 "client": {"name": string|null,     // the receiving client/company name, if shown
            "gstin": string|null},   // the RECEIVING client's GSTIN (the buyer issuing this GRN, not the supplier), if shown
 "lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units ACCEPTED (integer) — the quantity the client will pay for. When the GRN has both a Received and an Accepted column, use ACCEPTED (received minus short and rejected); a fully rejected line is 0
            "damagedQty": number|null,
            "rejectedQty": number|null,
            "invoiceNo": string|null, // the supplier invoice number THIS line belongs to, exactly as printed
            "invoiceDate": string|null, // that invoice's date, exactly as printed (repeat a header-level date on every line)
            "unitRate": number|null,  // per-unit price EXCLUDING GST, in rupees (the basic/unit rate column)
            "gstRate": number|null,   // total GST percent for the line (IGST, or CGST+SGST added together), e.g. 5
            "gstAmount": number|null, // total GST rupees for the line, if printed
            "lineAmount": number|null}]} // the line's total value INCLUDING GST, if printed — a printed 0.00 is 0, not null
Quantities are integers. Dates on these documents are day-first (DD/MM/YYYY). Copy numbers exactly; never compute a
value that isn't printed. If a column is absent, use null.`

  const resp = await client.messages.create({
    // Sonnet 5 (was Haiku 4.5) — GRN reconciliation is money-critical and Haiku mis-reads dense tabular
    // SKU codes off client PDFs (e.g. "783207"→"78LCL"). Thinking disabled to keep this a fast, pure
    // PDF→JSON extraction — Sonnet 5 runs adaptive thinking by default, which would share the output-token
    // budget with the JSON and risk truncating it. Known-SKU validation (grnSkuValidate) catches any
    // mis-read that still slips through. 12k tokens: billing fields roughly triple the per-line JSON.
    model: 'claude-sonnet-5',
    max_tokens: 12000,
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
  return normalizeParsedGrn(JSON.parse(json))
}
