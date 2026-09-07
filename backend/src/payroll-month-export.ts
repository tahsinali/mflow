import 'dotenv/config'
import fs from 'fs'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import WorkerAdvance from './models/WorkerAdvance'

const MONTH = '2026-08', ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const doc = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  if (!doc) throw new Error('no closed PayrollMonth for ' + MONTH)

  const cols = ['userName', 'userId', 'wageType', 'monthlyWage', 'dailyRate', 'dailyHours',
    'payableDays', 'presentDays', 'unauthorisedDays', 'approvedOtMinutes',
    'earned', 'deduction', 'otPay', 'advanceRecovered', 'netPayable', 'partialMonth']
  const esc = (v: any) => {
    const s = v == null ? '' : String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [...(doc.lines ?? [])].sort((a: any, b: any) =>
    String(a.userName).localeCompare(String(b.userName)))

  const rows = [cols.join(',')]
  for (const l of lines) rows.push(cols.map(c => esc(l[c])).join(','))
  rows.push('')
  rows.push(['TOTAL', '', '', '', '', '', '', '', '', '',
    doc.totals?.earned, doc.totals?.deduction, doc.totals?.otPay,
    doc.totals?.advanceRecovered, doc.totals?.netPayable, ''].join(','))
  rows.push('')
  rows.push(`# month,${MONTH}`)
  rows.push(`# closedAt,${doc.closedAt?.toISOString?.() ?? doc.closedAt}`)
  rows.push(`# closedBy,${esc(doc.closedByName ?? '')}`)
  rows.push(`# policySnapshot,${esc(JSON.stringify(doc.policySnapshot))}`)
  rows.push(`# exportedAt,${new Date().toISOString()}`)
  rows.push('# NOTE: advanceRecovered is entered by hand at close and is DESTROYED by a reopen.')
  rows.push('# These are the values that must be re-entered exactly if the month is re-closed.')

  const csv = rows.join('\n') + '\n'
  const out = `/tmp/mflow-payout-${MONTH}.csv`
  fs.writeFileSync(out, csv)

  // The recoveries, called out separately — they are the only unreproducible part.
  const advances = await WorkerAdvance.find({ orgId: ORG, 'recoveries.month': MONTH }).lean() as any[]
  const recov: string[] = ['worker,amount,advancePaidOn,advanceId']
  for (const a of advances) {
    for (const r of (a.recoveries ?? []).filter((r: any) => r.month === MONTH)) {
      recov.push([esc(a.userName ?? a.userId), r.amount,
        a.paidOn?.toISOString?.().slice(0, 10) ?? '', String(a._id)].join(','))
    }
  }
  const recOut = `/tmp/mflow-advance-recoveries-${MONTH}.csv`
  fs.writeFileSync(recOut, recov.join('\n') + '\n')

  console.log('wrote', out, `(${lines.length} lines)`)
  console.log('wrote', recOut, `(${recov.length - 1} recoveries)`)
  console.log('\n--- advance recoveries (the irreplaceable bit) ---')
  console.log(recov.join('\n'))
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
