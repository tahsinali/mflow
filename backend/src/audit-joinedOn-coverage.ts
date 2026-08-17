import 'dotenv/config'
import { connectDB } from './db'
import User from './models/User'
import WorkerWage from './models/WorkerWage'
import PayrollMonth from './models/PayrollMonth'

// Audit script: read-only, MONGODB_DB=mflow for prod
//
// Before Phase 1 (enrolment pivot from WorkerWage to User.joinedOn), identify any worker
// who currently has a WorkerWage row but lacks a joinedOn date. Such a worker would
// silently vanish from the roster once the pivot lands.
//
// Also confirms no closed PayrollMonth exists (expected: none at Phase 0).
//
// Run from backend/:
//   npx ts-node src/audit-joinedOn-coverage.ts

const ORG_ID = 'millstory-bangalore'

async function audit() {
  await connectDB()

  console.log(`\n=== AUDIT: joinedOn Coverage ===\n`)
  console.log(`Organization: ${ORG_ID}`)
  console.log(`Database: ${process.env.MONGODB_DB || 'prod (mflow)'}\n`)

  // 0.1 — Find all enrolled workers (have WorkerWage) and check joinedOn
  console.log('--- PART 0.1: joinedOn Coverage ---')

  // Get all active WorkerWage records for this org (unique users)
  const activeWages = await WorkerWage.find({
    orgId: ORG_ID,
    active: true,
  }).select('userId').distinct('userId')

  console.log(`Enrolled workers (active WorkerWage): ${activeWages.length}\n`)

  if (activeWages.length === 0) {
    console.log('✓ No enrolled workers found. Enrolment roster pivot is safe.\n')
  } else {
    // Load users for coverage check
    const enrolledUsers = await User.find({
      orgId: ORG_ID,
      firebaseUid: { $in: activeWages },
    }).select('firebaseUid email displayName joinedOn leftOn')

    const usersWithJoinedOn = enrolledUsers.filter(u => u.joinedOn)
    const usersWithoutJoinedOn = enrolledUsers.filter(u => !u.joinedOn)

    console.log(`  With joinedOn: ${usersWithJoinedOn.length}`)
    console.log(`  Without joinedOn: ${usersWithoutJoinedOn.length}\n`)

    if (usersWithoutJoinedOn.length > 0) {
      console.log('⚠ COVERAGE GAP — These enrolled workers lack joinedOn:')
      console.log('(A human must backfill these dates before Phase 1 lands.)\n')
      usersWithoutJoinedOn.forEach((u, idx) => {
        console.log(`${idx + 1}. ${u.displayName} (${u.email})`)
        console.log(`   userId: ${u.firebaseUid}`)
        console.log(`   leftOn: ${u.leftOn || 'still employed'}\n`)
      })
    } else {
      console.log('✓ All enrolled workers have joinedOn set. Enrolment roster pivot is safe.\n')
    }
  }

  // 0.2 — Check for closed PayrollMonth
  console.log('--- PART 0.2: Closed PayrollMonth ---')

  const closedMonths = await PayrollMonth.find({
    orgId: ORG_ID,
    status: 'closed',
  }).select('month closedAt closedBy').sort({ month: -1 })

  if (closedMonths.length === 0) {
    console.log('✓ No closed PayrollMonth found (expected at Phase 0).\n')
  } else {
    console.log(`⚠ Found ${closedMonths.length} closed PayrollMonth record(s):`)
    closedMonths.forEach((pm) => {
      console.log(
        `  Month: ${pm.month} | Closed: ${pm.closedAt?.toISOString() || 'unknown'} | By: ${pm.closedBy || 'unknown'}`
      )
    })
    console.log(
      '\nBefore shipping, verify these frozen lines against any daily/monthly split or roster pivot.\n'
    )
  }

  console.log('=== End Audit ===\n')
  process.exit(0)
}

audit().catch((e) => {
  console.error('Audit error:', e)
  process.exit(1)
})
