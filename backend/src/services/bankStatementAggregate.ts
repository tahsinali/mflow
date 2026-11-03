import BankStatement from '../models/BankStatement'
import AccountEntry from '../models/AccountEntry'
import { monthCoverage } from './bankStatementCoverage'

const r2 = (n: number) => Math.round(n * 100) / 100

export async function computeMonthAggregate(orgId: string, month: string) {
  const stmts = await BankStatement.find({ orgId, month, status: 'committed' }).lean() as any[]
  let inSum = 0, outSum = 0, closingSum = 0
  const byCategory: { in: Record<string, { label: string; amount: number }>; out: Record<string, { label: string; amount: number }> } = { in: {}, out: {} }
  // Untagged remainder per direction (non-transfer lines with no categoryKey). Surfaced as its own
  // row so the summary reconciles — listed categories + untagged = section total — instead of untagged
  // money silently hiding inside the total. (Orphan-key rows still show under their stale label here;
  // the editable grid treats those as untagged for re-tagging — see LineGridEditor.)
  const untagged = { in: { count: 0, amount: 0 }, out: { count: 0, amount: 0 } }
  // Include the statement id + row count so the month view can expand an account and fetch its
  // committed transaction rows on demand (GET /bank-statements/:id) — the rows aren't inlined here
  // because a busy month runs to hundreds per account.
  const accounts = stmts.map(s => ({ id: String(s._id), accountLabel: s.accountLabel, openingBalance: s.openingBalance, closingBalance: s.closingBalance, lineCount: (s.lines ?? []).length,
    // Which days have rows + where the running balance breaks (= transactions missing) — the month view's coverage strip.
    coverage: monthCoverage(s.lines ?? [], s.openingBalance ?? null) }))
  for (const s of stmts) {
    closingSum += Number(s.closingBalance) || 0
    for (const l of (s.lines ?? [])) {
      if (l.isTransfer) continue                     // transfers excluded from net + category rollup
      const amt = Number(l.amount) || 0
      if (l.direction === 'in') inSum += amt; else outSum += amt
      if (l.categoryKey) {
        const side = byCategory[l.direction as 'in' | 'out']
        const cur = side[l.categoryKey] ?? { label: l.categoryLabel ?? l.categoryKey, amount: 0 }
        cur.amount = r2(cur.amount + amt); side[l.categoryKey] = cur
      } else {
        const u = untagged[l.direction as 'in' | 'out']
        u.count += 1; u.amount = r2(u.amount + amt)
      }
    }
  }
  const bankNet = r2(inSum - outSum)

  // MFlow net (cash basis): settled receivables − settled payables, settledAt within the month.
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) // first instant of next month, UTC
  const settled = await AccountEntry.find({ orgId, status: 'settled', settledAt: { $gte: start, $lt: end } })
    .select('type amount').lean() as any[]
  let arIn = 0, apOut = 0
  for (const e of settled) { if (e.type === 'receivable') arIn += Number(e.amount) || 0; else apOut += Number(e.amount) || 0 }
  const mflowNet = r2(arIn - apOut)
  const delta = r2(bankNet - mflowNet)
  const match = Math.abs(delta) <= Math.max(0.05 * Math.abs(bankNet), 1000)
  return { month, accounts, byCategory, untagged, inSum: r2(inSum), outSum: r2(outSum), bankNet, mflowNet, delta, match, closingSum: r2(closingSum) }
}
