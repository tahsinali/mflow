import Anthropic from '@anthropic-ai/sdk'

export interface ParsedGrnLine { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }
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
export interface ParsedGrn { documentKind?: 'grn' | 'debit_note' | 'other'; poNumber?: string | null; invoiceNos?: string[]; priorityPoRef?: string | null; client: { name: string | null; gstin: string | null }; lines: ParsedGrnLine[] }

// Matching key for invoice numbers: upper-case, every non-alphanumeric stripped, so MS/0412 ≡ MS-0412 ≡
// "ms 0412". A letter O inside the trailing number is read as zero — the GRN reader returns "MSO620" for
// MS0620 off real client PDFs. Compare with this; always STORE what was printed.
export function normInvoiceNo(s: string | null | undefined): string {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    .replace(/[O0-9]+$/, tail => /\d/.test(tail) ? tail.replace(/O/g, '0') : tail)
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
  const lines: ParsedGrnLine[] = (raw?.lines ?? [])
    .filter((l: any) => l && l.clientSku && Number.isFinite(l.receivedQty))
    .map((l: any) => ({
      clientSku: String(l.clientSku), batchCode: l.batchCode ?? null,
      receivedQty: Number(l.receivedQty),
      damagedQty: Number.isFinite(l.damagedQty) ? Number(l.damagedQty) : null,
      rejectedQty: Number.isFinite(l.rejectedQty) ? Number(l.rejectedQty) : null,
    }))
  const kindRaw = String(raw?.documentKind ?? 'grn').toLowerCase()
  const documentKind = kindRaw === 'debit_note' || kindRaw === 'other' ? kindRaw : 'grn'
  return { documentKind, poNumber, invoiceNos, client, lines }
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
 "client": {"name": string|null,     // the receiving client/company name, if shown
            "gstin": string|null},   // the client's GSTIN, if shown
 "lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units actually received/accepted (integer)
            "damagedQty": number|null,
            "rejectedQty": number|null}]}
Quantities are integers. Ignore prices. If a column is absent, use null.`

  const resp = await client.messages.create({
    // Sonnet 5 (was Haiku 4.5) — GRN reconciliation is money-critical and Haiku mis-reads dense tabular
    // SKU codes off client PDFs (e.g. "783207"→"78LCL"). Thinking disabled to keep this a fast, pure
    // PDF→JSON extraction — Sonnet 5 runs adaptive thinking by default, which would share the 4096-token
    // budget with the JSON and risk truncating it. Known-SKU validation (grnSkuValidate) catches any
    // mis-read that still slips through.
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
  return normalizeParsedGrn(JSON.parse(json))
}
