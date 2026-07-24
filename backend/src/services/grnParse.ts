import Anthropic from '@anthropic-ai/sdk'

export interface ParsedGrnLine { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }
export interface ParsedGrn { poNumber?: string | null; client: { name: string | null; gstin: string | null }; lines: ParsedGrnLine[] }

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
export function normalizeParsedGrn(raw: any): ParsedGrn {
  const poRaw = raw?.poNumber
  const poNumber = typeof poRaw === 'string' && poRaw.trim() ? poRaw.trim() : null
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
  return { poNumber, client, lines }
}

// Parse a client GRN PDF into received quantities + PO + client by handing the PDF straight to Claude.
export async function parseGrnPdf(base64Pdf: string): Promise<ParsedGrn> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this Goods Receipt Note (GRN). Return ONLY a JSON object, no prose:
{"poNumber": string|null,            // the purchase-order number this GRN references, if shown
 "client": {"name": string|null,     // the receiving client/company name, if shown
            "gstin": string|null},   // the client's GSTIN, if shown
 "lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units actually received/accepted (integer)
            "damagedQty": number|null,
            "rejectedQty": number|null}]}
Quantities are integers. Ignore prices. If a column is absent, use null.`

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
  return normalizeParsedGrn(JSON.parse(json))
}
