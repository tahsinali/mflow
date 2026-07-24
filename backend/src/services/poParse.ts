import Anthropic from '@anthropic-ai/sdk'

export interface ParsedPoLine { clientSku: string; description: string; qty: number; hsn?: string | null; unitPrice?: number | null; gstRate?: number | null }
export interface ParsedPo {
  poNumber: string
  clientName: string   // the BUYER (FirstClub / NOICE), not the vendor (MillStory/Rainier)
  clientGstin: string
  // The PO's delivery/dispatch date, ISO 'YYYY-MM-DD' or null. NOT trusted for scheduling — the
  // manager still confirms dispatchTargetDate in review. Used only as the run guard signal (refuse
  // merging two POs whose dates differ) and as the review pre-fill suggestion.
  dispatchDate: string | null
  lines: ParsedPoLine[]
}

// Parse a purchase-order PDF into structured fields by handing the PDF straight to Claude
// (native PDF support → tolerant of differing layouts, column names, dates, and garbled text).
export async function parsePoPdf(base64Pdf: string): Promise<ParsedPo> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this purchase order. Return ONLY a JSON object, no prose:
{"poNumber": string,
 "clientName": string,        // the BUYER's brand/company (e.g. FirstClub, NOICE/Moksh) — NOT the vendor MillStory / Rainier Foods
 "clientGstin": string,       // the BUYER's GSTIN
 "dispatchDate": string|null, // the delivery / dispatch / "deliver by" date as ISO 'YYYY-MM-DD'; null if no such date is present
 "lines": [{"clientSku": string,      // the "SKU Code" or "Item Code" column
            "description": string,    // item description, verbatim
            "qty": number,            // integer order quantity (units)
            "unitPrice": number|null, // per-UNIT TRADE price the buyer actually pays us (the "Unit Price"/"Unit Cost"/"Rate"/"Basic Rate" column), exclusive of tax if both shown; null if absent. NOT the line total. NEVER take a printed "MRP"/"Retail Price"/"List Price" column — those are consumer prices, not what the buyer pays; if a line shows ONLY an MRP and no trade rate, return null.
            "hsn": string|null,
            "gstRate": number|null}]}  // the line's GST rate as a percent (e.g. 5, 12, 18) — sum of CGST%+SGST%, or the IGST%; null if absent
Extract ONLY the delivery/dispatch date into dispatchDate (ISO 'YYYY-MM-DD'); ignore PO/order/invoice dates and use null if none is shown. Extract unitPrice as a plain number (strip currency symbols/commas). Extract gstRate as the total GST percent for the line (CGST%+SGST% or IGST%); ignore tax *amounts*.`

  const resp = await client.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 4096,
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
  const parsed = JSON.parse(json) as ParsedPo
  parsed.dispatchDate = typeof parsed.dispatchDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dispatchDate)
    ? parsed.dispatchDate : null
  parsed.lines = (parsed.lines ?? [])
    .filter(l => l && l.clientSku && Number.isFinite(l.qty))
    .map(l => ({ ...l,
      unitPrice: Number.isFinite(l.unitPrice as number) && (l.unitPrice as number) >= 0 ? Number(l.unitPrice) : null,
      gstRate: Number.isFinite(l.gstRate as number) && (l.gstRate as number) >= 0 ? Number(l.gstRate) : null }))
  return parsed
}
