import BankStatement from '../models/BankStatement'
import ReimbursementClaim from '../models/ReimbursementClaim'
import { payeeOf } from './staffPay'
import { transactionKey } from './bankStatementSplit'

// Reimbursement cost in the MIS = bank payments tagged 'Reimbursement', in the month paid (Tahsin 2026-12-30: people
// do not always file a claim). The claim is never a cost of its own; when one matches the payment it only says which
// expense categories the money was for. A payment with no matching claim still counts, with no category.
export const REIMBURSEMENT_KEY = 'reimbursement'

export interface ReimbPayment { date: Date; payee: string; amount: number }
export interface ReimbClaim { name: string; total: number; createdAt: Date; paidAt?: Date | null; lines: { categoryKey: string; amount: number }[] }
export interface ReimbSplit extends ReimbPayment { parts: { categoryKey: string; amount: number }[] }   // parts empty = no claim found

const DAY = 864e5
// Anyone can file claims, so the search is bounded: the claims filed nearest the payment, and at most this many sums.
// Past the limit it settles for what it has found; at worst the payment is listed as having no claim.
const MAX_CLAIMS = 40, MAX_SUMS = 20_000
const first = (s: string) => String(s ?? '').toUpperCase().split(/[^A-Z]+/).filter(Boolean)[0] ?? ''

/** Pure: pair each payment, oldest first, with the fewest of that person's unused claims that add up to it (the bank
 *  rounds to the rupee). One transfer often settles several claims; a claim is used once, so a repeat payment of the
 *  same claim is left without one. */
export function matchClaims(payments: ReimbPayment[], claims: ReimbClaim[]): ReimbSplit[] {
  const used = new Set<ReimbClaim>()
  return [...payments].sort((a, b) => +a.date - +b.date).map(p => {
    const words = new Set(p.payee.split(/[^A-Z]+/))
    const open = claims.filter(c => !used.has(c) && c.total > 0 && first(c.name) && words.has(first(c.name))
      && +c.createdAt <= +p.date + 3 * DAY && (!c.paidAt || Math.abs(+c.paidAt - +p.date) < 21 * DAY))
      .sort((a, b) => Math.abs(+a.createdAt - +p.date) - Math.abs(+b.createdAt - +p.date)).slice(0, MAX_CLAIMS)
    const target = Math.round(p.amount * 100)
    let sums = new Map<number, ReimbClaim[]>([[0, []]])
    for (const c of open) {
      if (sums.size * 2 > MAX_SUMS) break
      const next = new Map(sums)
      for (const [sum, pick] of sums) {
        const t = sum + Math.round(c.total * 100)
        if (t < target + 100 && (next.get(t)?.length ?? Infinity) > pick.length + 1) next.set(t, [...pick, c])
      }
      sums = next
    }
    const hit = [...sums].filter(([t, pick]) => pick.length && Math.abs(t - target) < 100)
      .sort((a, b) => Math.abs(a[0] - target) - Math.abs(b[0] - target) || a[1].length - b[1].length)[0]
    if (!hit) return { ...p, parts: [] }
    hit[1].forEach(c => used.add(c))
    const lines = hit[1].flatMap(c => c.lines), total = lines.reduce((s, l) => s + l.amount, 0)
    return { ...p, parts: total > 0 ? lines.map(l => ({ categoryKey: l.categoryKey, amount: l.amount * p.amount / total })) : [] }
  })
}

/** The month's tagged payments, split by claim. Matched over ALL months so a claim paid last month is not reused. */
export async function reimbursementsForMonth(orgId: string, month: string): Promise<ReimbSplit[]> {
  const [stmts, claims] = await Promise.all([
    BankStatement.find({ orgId, status: 'committed', month: { $lte: month }, 'lines.categoryKey': REIMBURSEMENT_KEY })
      .select('month lines.date lines.direction lines.categoryKey lines.amount lines.description lines.counterparty').lean() as any,
    loadClaims(orgId),
  ]) as [any[], ReimbClaim[]]
  const payments = stmts.flatMap(s => (s.lines ?? [])
    .filter((l: any) => l.direction === 'out' && l.categoryKey === REIMBURSEMENT_KEY)
    .map((l: any) => ({ month: s.month, date: new Date(l.date ?? `${s.month}-01`), payee: payeeOf(l.description || l.counterparty || ''), amount: Number(l.amount) || 0 })))
  const split = matchClaims(payments, claims)
  return split.filter(r => (r as any).month === month)
}

const loadClaims = async (orgId: string): Promise<ReimbClaim[]> =>
  ((await ReimbursementClaim.find({ orgId, status: { $in: ['submitted', 'needs_info', 'approved', 'paid'] } })
    .select('submittedByName total createdAt paidAt lines.categoryKey lines.amount').lean()) as any[])
    .map(c => ({ name: c.submittedByName, total: c.total, createdAt: c.createdAt, paidAt: c.paidAt, lines: c.lines ?? [] }))

export interface BankRow { date?: string | Date | null; direction: string; amount: number; counterparty?: string | null; description?: string | null; referenceNo?: string | null }
// Fields picked one by one: a saved row can be a Mongoose subdocument, which does not spread.
export const rowKey = (l: BankRow) => transactionKey({
  date: l.date ? new Date(l.date).toISOString() : null, direction: l.direction, amount: l.amount,
  counterparty: l.counterparty, description: l.description, referenceNo: l.referenceNo,
})

/** Tags for statement rows that pay someone back for a claim, by row index: the claim's category when it has just one,
 *  'reimbursement' when it is mixed (the MIS then splits it by claim). Payments already saved take their claims first,
 *  so an old claim is not used again for a new payment of the same amount. */
export async function tagsFromClaims(orgId: string, rows: BankRow[]): Promise<Map<number, string>> {
  const tags = new Map<number, string>()
  const dated = rows.map((l, index) => ({ l, index })).filter(x => x.l.direction === 'out' && x.l.date)
  if (!dated.length) return tags
  const claims = await loadClaims(orgId)
  if (!claims.length) return tags
  const names = new Set(claims.map(c => first(c.name)))
  const pay = (l: BankRow, index: number) => ({ index, date: new Date(l.date!), payee: payeeOf(l.description || l.counterparty || ''), amount: Number(l.amount) || 0 })
  const toClaimant = (p: { payee: string }) => p.payee.split(/[^A-Z]+/).some(w => names.has(w))
  const times = dated.map(x => +new Date(x.l.date!))
  const from = new Date(Math.min(...times) - 45 * DAY).toISOString().slice(0, 7), to = new Date(Math.max(...times)).toISOString().slice(0, 7)
  const saved = await BankStatement.find({ orgId, status: 'committed', month: { $gte: from, $lte: to } }).select('lines').lean() as any[]
  const inFile = new Set(rows.map(rowKey))
  const earlier = saved.flatMap(s => (s.lines ?? []) as BankRow[]).filter(l => l.direction === 'out' && l.date && !inFile.has(rowKey(l))).map(l => pay(l, -1))
  for (const m of matchClaims([...earlier, ...dated.map(x => pay(x.l, x.index))].filter(toClaimant), claims)) {
    const index = (m as any).index as number
    if (index < 0 || !m.parts.length) continue
    const cats = new Set(m.parts.map(x => x.categoryKey))
    tags.set(index, cats.size === 1 ? [...cats][0] : REIMBURSEMENT_KEY)
  }
  return tags
}
