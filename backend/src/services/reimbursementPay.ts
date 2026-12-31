import BankStatement from '../models/BankStatement'
import ReimbursementClaim from '../models/ReimbursementClaim'
import { payeeOf } from './staffPay'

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
    ReimbursementClaim.find({ orgId, status: { $in: ['submitted', 'needs_info', 'approved', 'paid'] } })
      .select('submittedByName total createdAt paidAt lines.categoryKey lines.amount').lean() as any,
  ]) as [any[], any[]]
  const payments = stmts.flatMap(s => (s.lines ?? [])
    .filter((l: any) => l.direction === 'out' && l.categoryKey === REIMBURSEMENT_KEY)
    .map((l: any) => ({ month: s.month, date: new Date(l.date ?? `${s.month}-01`), payee: payeeOf(l.description || l.counterparty || ''), amount: Number(l.amount) || 0 })))
  const split = matchClaims(payments, claims.map(c => ({ name: c.submittedByName, total: c.total, createdAt: c.createdAt, paidAt: c.paidAt, lines: c.lines ?? [] })))
  return split.filter(r => (r as any).month === month)
}
