/**
 * READ-ONLY: what the 2026-09-12 payout redesign does to a month that has already been paid.
 *
 * Run against PROD to answer the only question that matters before deploying it — does anybody's
 * take-home move? Compares the frozen `PayrollMonth` lines (computed under the OLD rules) against
 * what `computeMonth` produces today.
 *
 *   cd backend && MONGODB_DB=mflow npx tsx src/payout-redesign-impact.ts 2026-08
 *
 * Writes nothing. `computeMonth` is a pure read and this never calls materialization, so it cannot
 * create or alter an AttendanceDay. Modelled on payroll-offday-impact.ts from the 2026-09-07 work.
 *
 * The expected result for a DAILY wager is zero movement: the redesign turns
 * `earned = paidDays × rate` into `salary − unpaid × rate`, which is the same number. A MONTHLY
 * employee's deduction CAN move, because their divisor changed from their own working days to the
 * org's `absenceDivisor` — that is the intended change, and this is how you see its size.
 */
import 'dotenv/config'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import { computeMonth } from './services/payroll'

const rs = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')

async function main() {
  const month = process.argv[2]
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) {
    console.error('usage: tsx src/payout-redesign-impact.ts YYYY-MM'); process.exit(1)
  }
  await connectDB()

  const frozenMonths = await PayrollMonth.find({ month }).lean() as any[]
  // process.exit on EVERY path — mongoose keeps the event loop alive, so a bare `return` here hangs
  // the script rather than ending it.
  if (!frozenMonths.length) {
    console.log(`No closed PayrollMonth for ${month} in db "${process.env.MONGODB_DB ?? '(uri default)'}" — nothing to compare.`)
    process.exit(0)
  }

  for (const fm of frozenMonths) {
    console.log(`\n=== ${fm.orgId} · ${month} · closed ${fm.closedAt?.toISOString?.().slice(0, 10) ?? '?'} ===`)
    const now = await computeMonth(fm.orgId, month)
    const byUser = new Map(now.lines.map(l => [l.userId, l]))

    // Take-home BEFORE advance recovery, on both sides — an advance is a cash settlement, not pay,
    // and the frozen netPayable has it subtracted while a fresh computation does not.
    const payOf = (l: any) => (l.earned ?? 0) - (l.deduction ?? 0) + (l.otPay ?? 0)

    let moved = 0, unchanged = 0, deltaTotal = 0
    const rows: string[] = []
    for (const old of fm.lines ?? []) {
      const next = byUser.get(old.userId)
      if (!next) { rows.push(`  ${(old.userName || old.userId).padEnd(22)} NO LONGER ON THE PAYOUT`); continue }
      const delta = payOf(next) - payOf(old)
      if (Math.abs(delta) < 0.5) { unchanged++; continue }
      moved++; deltaTotal += delta
      rows.push(
        `  ${(old.userName || old.userId).padEnd(22)} ${String(next.wageType).padEnd(8)} ` +
        `${rs(payOf(old)).padStart(10)} → ${rs(payOf(next)).padStart(10)}  ` +
        `${(delta > 0 ? '+' : '') + rs(delta)}   ` +
        `rate ${rs(old.dailyRate ?? 0)}→${rs(next.dailyRate ?? 0)}  ` +
        `days ${old.payableDays ?? '?'}→${next.paidDays ?? '?'}/${next.plannedDays ?? '?'}`)
    }

    console.log(`${fm.lines?.length ?? 0} lines · ${unchanged} unchanged · ${moved} moved`)
    if (rows.length) { console.log('\nMOVED:'); rows.forEach(r => console.log(r)) }
    console.log(`\nNet change to the month's wage bill: ${deltaTotal >= 0 ? '+' : ''}${rs(deltaTotal)}`)
    if (moved === 0) console.log('(Reclassification only — no take-home moves.)')
  }
  process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
