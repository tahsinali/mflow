import Anthropic from '@anthropic-ai/sdk'
import { sortChronologically } from './bankStatementSplit'

// The org's income/expense category chart, passed into the parse so Claude can assign a real
// categoryKey per line instead of a free-text guess. Income keys are valid on credits ('in'),
// expense keys on debits ('out').
export interface CategoryChart {
  income: { key: string; label: string }[]
  expense: { key: string; label: string }[]
}

export interface ParsedStatementLine {
  date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number
  // A real key from the provided chart, validated server-side (null if none matched or no chart).
  categoryKey: string | null
  // The category/tag text the source itself carried for this row (authoritative import), or null
  // when the source had no category column. Used to surface "unrecognized category" labels — the
  // ones the user tagged locally that don't yet exist in the MFlow chart.
  sourceCategory: string | null
  // The source's own Chq/Ref No, UTR, or transaction ID for this row, if it has one. A far more
  // reliable identity for "is this the same transaction I saw before" than counterparty text, which
  // the AI can transcribe slightly differently across separate parses of the same underlying data.
  referenceNo: string | null
  // The running/ledger balance the source printed for THIS row (after the transaction posted), if it
  // has such a column. Lets commit-time code derive per-month opening/closing balances deterministically
  // instead of trusting the AI to do running arithmetic over dozens of rows.
  balanceAfter: number | null
}
export interface ParsedStatement {
  month: string | null; accountLabel: string | null
  openingBalance: number | null; closingBalance: number | null
  lines: ParsedStatementLine[]
}

const str = (v: any): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
// Number(null) is 0 (finite) — guard explicitly so a genuine null from Claude doesn't get
// coerced into a false "opening balance of zero".
const num = (v: any): number | null => {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
// Map a raw direction/credit-debit token to our 'in'|'out'. Credit = money in.
const dir = (v: any): 'in' | 'out' | null => {
  const s = String(v ?? '').toLowerCase()
  if (s === 'in' || s === 'credit' || s === 'cr') return 'in'
  if (s === 'out' || s === 'debit' || s === 'dr') return 'out'
  return null
}

const r2 = (n: number) => Math.round(n * 100) / 100

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
// When a chart is provided, categoryKey is validated against it AND against the row's direction
// (income keys only on credits, expense keys only on debits) — anything else is dropped to null so
// a hallucinated or misdirected key can never be committed.
export function normalizeParsedStatement(raw: any, chart?: CategoryChart): ParsedStatement {
  const incomeKeys = new Set((chart?.income ?? []).map(c => c.key))
  const expenseKeys = new Set((chart?.expense ?? []).map(c => c.key))
  const monthRaw = str(raw?.month)
  const month = monthRaw && /^\d{4}-\d{2}$/.test(monthRaw) ? monthRaw : null
  const lines: ParsedStatementLine[] = (raw?.lines ?? [])
    .map((l: any) => {
      const direction = dir(l?.direction)
      const amount = num(l?.amount)
      if (!direction || amount === null) return null
      const rawKey = str(l?.categoryKey)
      const validKeys = direction === 'in' ? incomeKeys : expenseKeys
      const categoryKey = rawKey && validKeys.has(rawKey) ? rawKey : null
      return {
        date: str(l?.date), description: str(l?.description) ?? '',
        counterparty: str(l?.counterparty), direction,
        amount: Math.abs(Math.round(amount * 100) / 100),
        categoryKey,
        sourceCategory: str(l?.sourceCategory),
        referenceNo: str(l?.referenceNo),
        balanceAfter: num(l?.balanceAfter),
      }
    })
    .filter((l: ParsedStatementLine | null): l is ParsedStatementLine => l !== null)

  // Derive the file-level opening/closing balance from the per-row running balance when Claude
  // didn't find an explicit opening/closing line to transcribe — computed deterministically here
  // rather than trusting the AI's own arithmetic over a long list of rows. Sorted chronologically
  // first (NOT raw parse order — many bank exports list rows newest-first, which would otherwise
  // hand "opening balance" derivation the file's most RECENT transaction instead of its earliest).
  let openingBalance = num(raw?.openingBalance)
  let closingBalance = num(raw?.closingBalance)
  const withBalance = sortChronologically(lines.filter(l => l.balanceAfter !== null))
  if (openingBalance === null && withBalance.length) {
    const first = withBalance[0]
    openingBalance = r2(first.balanceAfter! - (first.direction === 'in' ? first.amount : -first.amount))
  }
  if (closingBalance === null && withBalance.length) {
    closingBalance = withBalance[withBalance.length - 1].balanceAfter
  }

  return { month, accountLabel: str(raw?.accountLabel), openingBalance, closingBalance, lines }
}

const BASE_INSTRUCTION = `Extract this bank statement. Return ONLY a JSON object, no prose:
{"month": "YYYY-MM"|null,               // the statement period
 "accountLabel": string|null,           // bank + account type if shown, e.g. "HDFC Current"
 "openingBalance": number|null,         // ONLY if the statement literally prints an opening/brought-forward balance line — null otherwise, do not compute it
 "closingBalance": number|null,         // ONLY if the statement literally prints a closing/carried-forward balance line — null otherwise, do not compute it
 "lines": [{"date": "YYYY-MM-DD"|"YYYY-MM-DDTHH:MM:SS"|null,  // include the time-of-day EXACTLY as the source shows it whenever it has one (e.g. a "Transaction Date" column with a timestamp) — a busy day can have a dozen+ transactions, and the time is what lets balance derivation tell them apart. Date-only is fine ONLY when the source truly has no time component.
            "description": string,        // raw narration
            "counterparty": string|null,  // normalized payer/payee name, e.g. "ACME FOODS", "Landlord"
            "direction": "in"|"out",       // credit=in, debit=out
            "amount": number,              // positive rupees
            "referenceNo": string|null,    // the source's own Chq/Ref No, UTR, or transaction ID for this row, if it has one
            "balanceAfter": number|null,   // the running/ledger balance the source printed for this row (after this transaction), if it has such a column
            "sourceCategory": string|null, // the value from the source's OWN category/tag column for this row, or null if the source has no such column
            "categoryKey": string|null}]}  // see category instructions below
Amounts are positive. "amount" is always the transaction amount, never the running balance. If a field is absent, use null — never invent or compute a value yourself, including for openingBalance/closingBalance (that's derived downstream from balanceAfter).`

// Append the category chart so Claude can assign a real key. It's told to (a) honor a category
// column when the source has one, mapping it to the closest chart key, and (b) otherwise infer
// semantically — so hundreds of differently-named delivery riders all map to one "Delivery" key.
function buildInstruction(chart?: CategoryChart): string {
  if (!chart || (!chart.income.length && !chart.expense.length)) return BASE_INSTRUCTION
  const fmt = (cs: { key: string; label: string }[]) => cs.map(c => `${c.key} (${c.label})`).join(', ') || '(none)'
  return `${BASE_INSTRUCTION}

For "categoryKey", choose the single best-matching key from the chart below, or null if none fits.
- If the source has its own category/tag column, map that label to the closest chart key.
- Otherwise infer from the narration (e.g. many differently-named delivery riders all map to one delivery key).
- Use an INCOME key only when direction is "in"; use an EXPENSE key only when direction is "out".
- Return the key exactly as written (the part before the parenthesis). If unsure, use null — never invent a key.
INCOME keys: ${fmt(chart.income)}
EXPENSE keys: ${fmt(chart.expense)}`
}

// Parse a bank statement (PDF or CSV) by handing it straight to Claude. When a category chart is
// supplied, Claude also assigns a real categoryKey per line (authoritative import + semantic tagging).
export async function parseBankStatement(base64: string, mediaType: string, chart?: CategoryChart): Promise<ParsedStatement> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const instruction = buildInstruction(chart)
  const content: any[] = mediaType === 'application/pdf'
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }, { type: 'text', text: instruction }]
    : [{ type: 'text', text: `CSV bank statement:\n\n${Buffer.from(base64, 'base64').toString('utf8')}\n\n${instruction}` }]
  // Stream with a high output ceiling: a full month of transactions can run well past
  // the old 8192-token cap, which silently truncated the JSON mid-array and made the
  // whole upload fail. Streaming avoids the SDK/Cloud Run timeout at large max_tokens.
  const stream = client.messages.stream({ model: 'claude-haiku-4-5', max_tokens: 64000, messages: [{ role: 'user', content }] })
  const resp = await stream.finalMessage()
  // Fail loudly on truncation instead of handing a half-written array to JSON.parse.
  if (resp.stop_reason === 'max_tokens') throw new Error('statement too large: parse output hit the token limit')
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  return normalizeParsedStatement(JSON.parse(json), chart)
}
