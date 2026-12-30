import BankStatement from '../models/BankStatement'
import User from '../models/User'
import { bucketForRoles, type PayrollBucket } from './pnlLines'

// Staff cost in the MIS = what the bank paid staff in the month, on every committed statement (Tahsin 2026-12-30).
// Payroll is only indicative: what is actually paid differs. Before this, staff lines came from payroll AND bank
// payments tagged Salary were added on top, so Dec 2026 counted ₹2.94L twice. It is the month PAID, so December
// carries November's salaries. Payroll and logged expenses under these tags never enter the MIS.
export const STAFF_PAY_KEYS: readonly string[] = ['wages', 'salary', 'overtime']

export interface StaffPayRow { payee: string; line: PayrollBucket; amount: number; payments: number }
export interface StaffPay { statementsFound: number; pools: Record<PayrollBucket, number>; rows: StaffPayRow[] }

const paise = (n: number) => Math.round(n * 100) / 100
const wordsOf = (s: unknown) => String(s ?? '').toUpperCase().split(/[^A-Z]+/).filter(Boolean)

/** Pure: the name part of a bank narration — "NEFT-DEVI B-CMS344…" → "DEVI B", "UPI/B  DEVI/SBIN/40…/x" → "B DEVI". */
export function payeeOf(description: string): string {
  const s = String(description ?? '').trim()
  const m = s.match(/^UPI\/([^/]+)/i) ?? s.match(/^SentIMPS\d*([^/]+)/i) ?? s.match(/^(?:NEFT|IMPS|RTGS)[-/](.+?)(?:-[A-Z]*\d{6,}.*)?$/i)
  return (m?.[1] ?? s).replace(/\s+/g, ' ').trim().toUpperCase() || 'UNKNOWN'
}

/** Pure: the MIS line for a payee. The bank gives only a name, so supervisors / QA / management are recognised by
 *  their MFlow first name as a whole word (RAJA is not RAJKUMAR); everyone else paid is floor staff. */
export function staffLineFor(payee: string, office: { name: string; line: PayrollBucket }[]): { name: string | null; line: PayrollBucket } {
  const words = new Set(wordsOf(payee))
  const hits = office.filter(o => words.has(o.name))
  return hits.length && hits.every(h => h.line === hits[0].line) ? hits[0] : { name: null, line: 'contract' }
}

export async function staffPayForMonth(orgId: string, month: string): Promise<StaffPay> {
  const [stmts, users] = await Promise.all([
    BankStatement.find({ orgId, month, status: 'committed' }).select('lines.direction lines.categoryKey lines.amount lines.description lines.counterparty').lean() as any,
    User.find({ orgId }).select('displayName roles').lean() as any,
  ]) as [any[], any[]]
  const office = users.map(u => ({ name: wordsOf(u.displayName)[0] ?? '', line: bucketForRoles(u.roles) }))
    .filter(o => o.name && o.line !== 'contract')
  const pools: Record<PayrollBucket, number> = { contract: 0, supervisor_qa: 0, management: 0 }
  const rows = new Map<string, StaffPayRow>()
  for (const s of stmts) for (const l of s.lines ?? []) {
    if (l.direction !== 'out' || !STAFF_PAY_KEYS.includes(String(l.categoryKey))) continue
    const amount = Number(l.amount) || 0
    const payee = payeeOf(l.description || l.counterparty || '')
    const who = staffLineFor(payee, office)
    pools[who.line] += amount
    const key = who.name ?? payee
    const r = rows.get(key) ?? { payee: key, line: who.line, amount: 0, payments: 0 }
    r.amount = paise(r.amount + amount); r.payments += 1
    rows.set(key, r)
  }
  for (const k of Object.keys(pools) as PayrollBucket[]) pools[k] = paise(pools[k])
  return { statementsFound: stmts.length, pools, rows: [...rows.values()].sort((a, b) => b.amount - a.amount) }
}
