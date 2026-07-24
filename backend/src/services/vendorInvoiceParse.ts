import Anthropic from '@anthropic-ai/sdk'

export interface ParsedInvoiceLine { description: string; qty: number; unit: string; unitCost: number | null; hsn?: string | null; gstRate: number | null; batchRef?: string | null }
export interface ParsedInvoice { vendorName: string; vendorGstin: string; invoiceNumber: string; date: string | null; lines: ParsedInvoiceLine[] }

const num = (v: unknown): number | null => (Number.isFinite(v as number) && (v as number) >= 0 ? Number(v) : null)

// Pure: keep only lines with a description + finite qty; coerce cost/gst to a number or null.
export function normalizeInvoice(raw: ParsedInvoice): ParsedInvoice {
  const lines = (raw.lines ?? [])
    .filter(l => l && typeof l.description === 'string' && l.description.trim() && Number.isFinite(l.qty))
    .map(l => ({
      description: l.description.trim(), qty: Number(l.qty), unit: (l.unit || 'kg').trim(),
      unitCost: num(l.unitCost), hsn: l.hsn ?? null, gstRate: num(l.gstRate), batchRef: l.batchRef ?? null,
    }))
  return { ...raw, lines }
}

export async function parseVendorInvoice(base64Pdf: string): Promise<ParsedInvoice> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const instruction = `Extract this vendor purchase invoice. Return ONLY a JSON object, no prose:
{"vendorName": string,        // the SELLER/supplier issuing the invoice (e.g. Rainier Foods), NOT the buyer MillStory
 "vendorGstin": string,       // the seller's GSTIN
 "invoiceNumber": string,
 "date": "YYYY-MM-DD"|null,
 "lines": [{"description": string,   // item description, verbatim
            "qty": number,           // quantity received in the stated unit
            "unit": string,          // e.g. "kg", "bag"
            "unitCost": number|null, // per-UNIT price paid, exclusive of tax if both shown; null if absent. NOT the line total.
            "hsn": string|null,
            "gstRate": number|null,  // line GST percent (CGST%+SGST% or IGST%); null if absent
            "batchRef": string|null}]} // supplier batch/lot number if printed, else null
Dates may be ISO or like "Jun 20, 2026" — normalise to YYYY-MM-DD. Strip currency symbols/commas from numbers.`
  const resp = await client.messages.create({
    model: 'claude-haiku-4-5', max_tokens: 4096,
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
      { type: 'text', text: instruction },
    ] }],
  })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as ParsedInvoice
  return normalizeInvoice(json)
}
