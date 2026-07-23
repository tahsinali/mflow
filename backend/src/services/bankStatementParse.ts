import Anthropic from '@anthropic-ai/sdk'

export interface ParsedStatementLine {
  date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number; suggestedCategory: string | null
}
export interface ParsedStatement {
  month: string | null; accountLabel: string | null
  openingBalance: number | null; closingBalance: number | null
  lines: ParsedStatementLine[]
}

const str = (v: any): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const num = (v: any): number | null => { const n = Number(v); return Number.isFinite(n) ? n : null }
// Map a raw direction/credit-debit token to our 'in'|'out'. Credit = money in.
const dir = (v: any): 'in' | 'out' | null => {
  const s = String(v ?? '').toLowerCase()
  if (s === 'in' || s === 'credit' || s === 'cr') return 'in'
  if (s === 'out' || s === 'debit' || s === 'dr') return 'out'
  return null
}

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
export function normalizeParsedStatement(raw: any): ParsedStatement {
  const monthRaw = str(raw?.month)
  const month = monthRaw && /^\d{4}-\d{2}$/.test(monthRaw) ? monthRaw : null
  const lines: ParsedStatementLine[] = (raw?.lines ?? [])
    .map((l: any) => {
      const direction = dir(l?.direction)
      const amount = num(l?.amount)
      if (!direction || amount === null) return null
      return {
        date: str(l?.date), description: str(l?.description) ?? '',
        counterparty: str(l?.counterparty), direction,
        amount: Math.abs(Math.round(amount * 100) / 100),
        suggestedCategory: str(l?.suggestedCategory),
      }
    })
    .filter((l: ParsedStatementLine | null): l is ParsedStatementLine => l !== null)
  return { month, accountLabel: str(raw?.accountLabel), openingBalance: num(raw?.openingBalance), closingBalance: num(raw?.closingBalance), lines }
}

const INSTRUCTION = `Extract this bank statement. Return ONLY a JSON object, no prose:
{"month": "YYYY-MM"|null,               // the statement period
 "accountLabel": string|null,           // bank + account type if shown, e.g. "HDFC Current"
 "openingBalance": number|null,
 "closingBalance": number|null,
 "lines": [{"date": "YYYY-MM-DD"|null,
            "description": string,        // raw narration
            "counterparty": string|null,  // normalized payer/payee name, e.g. "ACME FOODS", "Landlord"
            "direction": "in"|"out",       // credit=in, debit=out
            "amount": number,              // positive rupees
            "suggestedCategory": string|null}]}  // your best-guess category label
Amounts are positive. Ignore running-balance columns for the amount. If a field is absent, use null.`

// Parse a bank statement (PDF or CSV) by handing it straight to Claude.
export async function parseBankStatement(base64: string, mediaType: string): Promise<ParsedStatement> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const content: any[] = mediaType === 'application/pdf'
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }, { type: 'text', text: INSTRUCTION }]
    : [{ type: 'text', text: `CSV bank statement:\n\n${Buffer.from(base64, 'base64').toString('utf8')}\n\n${INSTRUCTION}` }]
  const resp = await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 8192, messages: [{ role: 'user', content }] })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  return normalizeParsedStatement(JSON.parse(json))
}
