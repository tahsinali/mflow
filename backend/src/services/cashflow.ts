// Pure weekly cash-flow bucketing. Weeks are 7-day windows starting at the start of the current IST
// week (Monday). Open receivables/payables with a dueDate land in a week or the overdue bucket;
// committed payables (no dueDate) are summed separately. RUNNING is an absolute projected balance =
// CURRENT balance + cumulative net. The opening balance is set manually (we can't read the real bank
// balance) as of `asOf`; the CURRENT balance is that opening balance minus pre-paid business-account
// expenses that were logged (settled) AFTER the anchor date — real cash that has already left the
// account since the user last set the balance. Other settled/cancelled entries are ignored (paid
// POs / reimbursements are assumed reconciled into the manual opening balance).
export interface FlowEntry {
  type: 'receivable' | 'payable'; status: string; amount: number; dueDate: Date | null
  sourceKind?: string; settledAt?: Date | null
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

function startOfIstWeek(now: Date): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS)
  const dow = (ist.getUTCDay() + 6) % 7 // Mon=0 … Sun=6
  const midnightIstUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS
  return new Date(midnightIstUtc - dow * DAY)
}

export interface CashflowResult {
  openingBalance: number
  currentBalance: number            // openingBalance − prepaidSpentSinceAnchor
  prepaidSpentSinceAnchor: number   // settled pre-paid expenses logged after the anchor date
  asOf: string
  overdue: { in: number; out: number }
  committed: number
  weeks: { weekStart: string; in: number; out: number; net: number; running: number }[]
  totals: { arOutstanding: number; apDue: number }
}

export function buildCashflow(entries: FlowEntry[], opening: { balance: number; asOf: Date }, now: Date, weeks: number): CashflowResult {
  const weekStart = startOfIstWeek(now)
  const bounds: number[] = []
  for (let i = 0; i <= weeks; i++) bounds.push(weekStart.getTime() + i * 7 * DAY)

  const overdue = { in: 0, out: 0 }
  let committed = 0
  let prepaidSpentSinceAnchor = 0
  const totals = { arOutstanding: 0, apDue: 0 }
  const wk = Array.from({ length: weeks }, () => ({ in: 0, out: 0 }))

  for (const e of entries) {
    // A pre-paid business expense settled after the anchor date is cash that has already left the
    // account since the balance was last set — it decrements the current balance (and thus every
    // running figure), rather than being projected as a future outflow.
    if (e.status === 'settled') {
      if (e.sourceKind === 'prepaid_expense' && e.settledAt && e.settledAt.getTime() > opening.asOf.getTime()) {
        prepaidSpentSinceAnchor += e.amount
      }
      continue
    }
    if (e.status === 'committed' && e.type === 'payable') { committed += e.amount; continue }
    if (e.status !== 'open') continue
    if (e.type === 'receivable') totals.arOutstanding += e.amount; else totals.apDue += e.amount
    if (!e.dueDate) continue
    const t = e.dueDate.getTime()
    if (t < bounds[0]) { if (e.type === 'receivable') overdue.in += e.amount; else overdue.out += e.amount; continue }
    for (let i = 0; i < weeks; i++) {
      if (t >= bounds[i] && t < bounds[i + 1]) {
        if (e.type === 'receivable') wk[i].in += e.amount; else wk[i].out += e.amount
        break
      }
    }
  }

  const currentBalance = opening.balance - prepaidSpentSinceAnchor
  let running = currentBalance
  const weeksOut = wk.map((w, i) => {
    const net = w.in - w.out
    running += net
    return { weekStart: new Date(bounds[i]).toISOString(), in: w.in, out: w.out, net, running }
  })

  return {
    openingBalance: opening.balance, currentBalance, prepaidSpentSinceAnchor,
    asOf: opening.asOf.toISOString(), overdue, committed, weeks: weeksOut, totals,
  }
}
