import Anthropic from '@anthropic-ai/sdk'

export interface ParsedGrnLine { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }
export interface ParsedGrn { lines: ParsedGrnLine[]; poNumber?: string | null }

// Parse a Goods Receipt Note (GRN) PDF into received quantities by handing the PDF straight to Claude
// (native PDF support → tolerant of differing client GRN layouts). Mirrors poParse.
export async function parseGrnPdf(base64Pdf: string): Promise<ParsedGrn> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this Goods Receipt Note (GRN). Return ONLY a JSON object, no prose:
{"poNumber": string|null,            // the purchase-order number this GRN references, if shown
 "lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units actually received/accepted (integer)
            "damagedQty": number|null,
            "rejectedQty": number|null}]}
Quantities are integers. Ignore prices. If a column is absent, use null.`

  const resp = await client.messages.create({
    model: 'claude-opus-4-8',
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
  const parsed = JSON.parse(json) as ParsedGrn
  parsed.lines = (parsed.lines ?? []).filter(l => l && l.clientSku && Number.isFinite(l.receivedQty))
  parsed.poNumber = typeof parsed.poNumber === 'string' && parsed.poNumber.trim() ? parsed.poNumber.trim() : null
  return parsed
}
