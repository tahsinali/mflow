import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import LeaveLedger from './models/LeaveLedger'
import {
  accrueThrough, balancesFor, eachMonth, leavePolicy, prevMonth, rateField,
  LEAVE_TYPES, type LeaveRates,
} from './services/leave'
import { enrolledWorkers, orgToday } from './services/attendanceCalendar'
import { wageTypesForWorkers } from './services/wages'

// Sets an org's leave policy — the switch that turns leave balances on.
//
// WHY THIS EXISTS: the leave feature (ledger, monthly accrual, per-day debit) shipped in August
// 2026 and never ran, because everything in it is gated on `settings.leave.accrualFrom` and nothing
// in the app could write that field. The deployed backend ALREADY honours it, so this script alone
// switches leave on in production — no deploy needed. The in-app policy editor
// (PATCH /api/hr/leave/policy, branch feat/leave-fix) supersedes this script once it is live; this
// stays as the break-glass path and as the way to switch an org on before that deploy.
//
// WHAT IT DOES
//   1. writes settings.leave.{<type>PerMonth for every LEAVE_TYPE, accrualFrom}
//   2. runs accrueThrough, which credits EVERY fully-elapsed month from accrualFrom onward
//
// Step 2 is the dangerous half. Accrual is driven on read and walks the whole range in one go, so
// an accrualFrom months in the past hands the entire monthly roster that many months of leave at
// once. The dry run prints exactly how many months and how many workers before anything is written.
//
// LEAVE IS EARNED IN ARREARS (Shobhit, 2026-09-21): a month is credited once it has ENDED. Setting
// accrualFrom to the current month credits nothing until the 1st of next month. That is correct,
// not a failure — if you want the current month credited now, you are asking for advance accrual,
// which this codebase deliberately does not do.
//
// SAFETY: dry run by default. Refuses to move an existing accrualFrom EARLIER without --force,
// because that back-credits months the org has already been running without — the one change here
// that silently hands out leave nobody approved.
//
// Rates are positional, in services/leave.ts LEAVE_TYPES order: casual, annual, sick.
//
// Run:   MONGODB_DB=mflow npx ts-node src/set-leave-policy.ts millstory-bangalore 2026-09 1 1.5 0.5
// Apply: MONGODB_DB=mflow npx ts-node src/set-leave-policy.ts millstory-bangalore 2026-09 1 1.5 0.5 --apply
//                                                             <orgId>          <from> <casual annual sick>

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** Halves only, 0-31 — the same rule the route enforces. Pro-rata accrual produces halves; thirds
 *  are noise in a balance that is spent in whole days. */
const parseRate = (s: string): number | null => {
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 && n <= 31 && (n * 2) % 1 === 0 ? n : null
}

async function run() {
  const orgId = process.argv[2]
  const from = process.argv[3]
  // One positional rate per type, in LEAVE_TYPES order — so adding a type extends the CLI rather
  // than needing new flags.
  const parsed = LEAVE_TYPES.map((t, i) => [t, parseRate(process.argv[4 + i] ?? '')] as const)
  const apply = process.argv.includes('--apply')
  const force = process.argv.includes('--force')

  if (!orgId || !from || !MONTH_RE.test(from) || parsed.some(([, n]) => n === null)) {
    console.error(`usage: set-leave-policy.ts <orgId> <YYYY-MM> ${LEAVE_TYPES.map(t => `<${t}>`).join(' ')} [--apply] [--force]`)
    console.error('       rates are days per month, halves allowed (18/year = 1.5); 0 = this type accrues nothing')
    process.exit(2)
  }
  const rates = Object.fromEntries(parsed) as LeaveRates
  const totalPerMonth = LEAVE_TYPES.reduce((a, t) => a + rates[t], 0)

  await connectDB()
  const db = (await import('mongoose')).default.connection.db?.databaseName
  console.log(`\ndb "${db}"  org "${orgId}"\n`)

  const org = await Organization.findOne({ slug: orgId }).select('slug').lean() as any
  if (!org) { console.error(`No org with slug "${orgId}".`); process.exit(1) }

  const current = await leavePolicy(orgId)
  const today = await orgToday(orgId)
  const thisMonth = today.slice(0, 7)

  // Every month this will credit: accrualFrom .. the last month that has fully ended.
  const months = from > prevMonth(thisMonth) ? [] : eachMonth(from, prevMonth(thisMonth))

  const workers = await enrolledWorkers(orgId)
  const wageTypes = await wageTypesForWorkers(orgId, workers.map(w => w.userId))
  const monthly = workers.filter(w => (wageTypes.get(w.userId) ?? 'monthly') === 'monthly')

  console.log('current :', JSON.stringify({ ...current.rates, accrualFrom: current.accrualFrom ?? null }))
  console.log('new     :', JSON.stringify({ ...rates, accrualFrom: from }))
  console.log(`today   : ${today}  (last creditable month: ${prevMonth(thisMonth)})`)
  console.log(`workers : ${monthly.length} monthly of ${workers.length} enrolled — daily wagers accrue nothing`)
  console.log(`credits : ${months.length} month(s)${months.length ? ` — ${months[0]} … ${months[months.length - 1]}` : ' — nothing yet, the month in progress is credited once it ends'}`)
  console.log(`        ≈ ${(months.length * totalPerMonth * monthly.length).toFixed(1)} day(s) of leave across the roster\n`)

  // Moving the floor EARLIER back-credits months the org has been running without. Allowed — an org
  // may legitimately be adopting the feature mid-year — but never as a side effect of a rate change.
  if (current.accrualFrom && from < current.accrualFrom && !force) {
    console.error(`REFUSED: accrualFrom would move back from ${current.accrualFrom} to ${from}.`)
    console.error('That back-credits every month in between to the whole monthly roster.')
    console.error('Re-run with --force if that is genuinely what you want.\n')
    process.exit(1)
  }

  const existingAccruals = await LeaveLedger.countDocuments({ orgId, kind: 'accrual' })
  if (existingAccruals) console.log(`note: ${existingAccruals} accrual row(s) already exist; months already credited are never credited twice.\n`)

  if (!apply) {
    console.log('DRY RUN — nothing written. Re-run with --apply.\n')
    process.exit(0)
  }

  await Organization.updateOne({ slug: orgId }, {
    $set: {
      ...Object.fromEntries(LEAVE_TYPES.map(t => [`settings.leave.${rateField(t)}`, rates[t]])),
      'settings.leave.accrualFrom': from,
    },
  })
  const result = await accrueThrough(orgId, 'set-leave-policy')
  console.log(`Policy written. ${result.credited} accrual row(s) credited across ${result.months} month(s).\n`)

  const balances = await balancesFor(orgId, monthly.map(w => w.userId))
  for (const w of monthly) {
    const b = balances.get(w.userId)
    const cols = LEAVE_TYPES.map(t => `${t} ${String(b?.[t] ?? 0).padStart(5)}`).join('   ')
    console.log(`  ${(w.userName || w.userId).padEnd(24)} ${cols}`)
  }
  console.log('\nLeave is now ON for this org: paid leave will ask which balance it comes out of.')
  console.log('Days already recorded as paid leave carry no type and still debit nothing — tag them by')
  console.log('re-picking the balance on the month grid.\n')
}

run().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1) })
