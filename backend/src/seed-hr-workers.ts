import 'dotenv/config'
import mongoose from 'mongoose'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'
import WorkerWage from './models/WorkerWage'
import { primaryRole } from './services/roles'

// One-off: create the four floor-worker logins that close the "no login ⇒ cannot be paid" coverage
// gap (accepted 2026-08-05). Deliberately NOT modelled on seed-more-users.ts, which refuses to run
// against production — these are real people and prod is exactly where they belong.
//
// Two traps this script exists to navigate:
//
//   1. Firebase Auth is SHARED between local and prod (one project, `mflow-millstory`), while Mongo
//      is walled off per-environment by MONGODB_DB. Run the naive version from a dev shell and you
//      get a real prod login with its User doc in mflow_dev — a person who can sign in and whom the
//      app then cannot identify. So the target db is resolved explicitly and printed, and writing
//      requires --apply.
//
//   2. That same split means a half-finished run leaves a Firebase user with no Mongo row. Re-running
//      must repair that rather than crash on the duplicate email, so each worker is reconciled
//      independently: look up the Firebase user by email, create it only if absent, then upsert the
//      Mongo row against the uid we ended up with.
//
// Dry run (default) writes nothing:
//   MONGODB_DB=mflow npx ts-node src/seed-hr-workers.ts
// Apply:
//   MONGODB_DB=mflow npx ts-node src/seed-hr-workers.ts --apply

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

const ORG_ID = 'millstory-bangalore'
const ROLE = 'packer'
// Shared starting password. Self-service change already exists (Setup → password), so this is a
// handover credential, not a permanent one.
const PASSWORD = 'mill2026'
// They all started before this, but all attendance and payroll accounting begins in August — so
// August must read as a FULL month, not a mid-month join. joinedOn === the month's first day makes
// `partialMonth` false in computeMonth (it tests joinedOn > first), so they earn the full monthly
// wage rather than a pro-rated one, and no earlier date can ever be scored as an absence.
const JOINED_ON = new Date('2026-08-01T00:00:00.000Z')

// Wages apply FROM this month onward — a later raise is a new row, never an edit to this one.
// August because that is where all attendance and payroll accounting starts.
const EFFECTIVE_MONTH = '2026-08'
// dailyHours is per-worker because it is the denominator that prices an overtime hour
// (monthlyWage / absenceDivisor / dailyHours × otMultiplier). It does NOT decide when overtime
// starts accruing — that is the org-wide shift window (settings.attendance.shiftStart/EndMinutes,
// currently 09:00–18:00 = 9h). Anyone whose standard shift is longer than that window therefore
// books the difference as overtime every single day; see the note printed at the end of a run.
const WORKERS = [
  { email: 'imran@millstory.in', displayName: 'Imran', monthlyWage: 21600, dailyHours: 12 },
  { email: 'jamal@millstory.in', displayName: 'Jamal', monthlyWage: 21600, dailyHours: 12 },
  { email: 'bharat@millstory.in', displayName: 'Bharat', monthlyWage: 18000, dailyHours: 9 },
  { email: 'laxmi@millstory.in', displayName: 'Laxmi', monthlyWage: 12000, dailyHours: 8 },
]

const claimsFor = (displayName: string) =>
  ({ roles: [ROLE], role: primaryRole([ROLE]), orgId: ORG_ID, displayName })

async function main() {
  const apply = process.argv.includes('--apply')
  const uri = process.env.MONGODB_URI
  if (!uri) { console.error('FATAL: MONGODB_URI unset'); process.exit(1) }

  // Resolve the db the same way db.ts does, but print it — the whole hazard here is writing the
  // User docs somewhere other than where the app will look for them.
  const dbName = process.env.MONGODB_DB || (uri.match(/\/([^/?]+)\?/)?.[1] ?? '(from URI)')
  await mongoose.connect(uri, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {})

  console.log(`\nmode      : ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`)
  console.log(`mongo db  : ${mongoose.connection.name}  [resolved: ${dbName}]`)
  console.log(`firebase  : ${process.env.FIREBASE_PROJECT_ID}  (shared across local + prod)`)
  console.log(`org       : ${ORG_ID}`)
  console.log(`role      : ${ROLE}   joinedOn: ${JOINED_ON.toISOString().slice(0, 10)}`)
  console.log(`wages     : effective ${EFFECTIVE_MONTH}\n`)

  for (const w of WORKERS) {
    try {
      const existingFb = await getAuth().getUserByEmail(w.email).catch(() => null)
      const existingDoc = existingFb
        ? await User.findOne({ firebaseUid: existingFb.uid }).lean()
        : null

      const needsUser = !(existingFb && existingDoc)
      const action = existingFb
        ? (existingDoc ? 'login ok' : 'repair mongo row (firebase user exists)')
        : 'create firebase + mongo'

      if (!apply) {
        console.log(`would    ${w.email.padEnd(24)} ${action}; upsert wage ₹${w.monthlyWage} @ ${w.dailyHours}h — "${w.displayName}"`)
        continue
      }

      const uid = existingFb?.uid ?? (await getAuth().createUser({
        email: w.email, password: PASSWORD, displayName: w.displayName,
      })).uid

      if (needsUser) {
        await getAuth().setCustomUserClaims(uid, claimsFor(w.displayName))
        await User.create({
          orgId: ORG_ID, firebaseUid: uid, email: w.email, displayName: w.displayName,
          roles: [ROLE], joinedOn: JOINED_ON,
        })
      }

      // Upsert on the (orgId, userId, effectiveMonth) unique key exactly as routes/workerWages.ts
      // does, so re-running corrects a rate rather than colliding on the index. createdBy is a
      // script marker: no human uid is accountable for a seeded row.
      const wage = await WorkerWage.findOneAndUpdate(
        { orgId: ORG_ID, userId: uid, effectiveMonth: EFFECTIVE_MONTH },
        {
          $set: { userName: w.displayName, monthlyWage: w.monthlyWage, dailyHours: w.dailyHours, active: true },
          $setOnInsert: {
            orgId: ORG_ID, userId: uid, effectiveMonth: EFFECTIVE_MONTH, createdBy: 'seed-hr-workers',
          },
        },
        { upsert: true, new: true, rawResult: true } as any,
      ) as any
      const wageAction = wage?.lastErrorObject?.updatedExisting ? 'wage updated' : 'wage created'
      console.log(`${(needsUser ? 'created' : 'ok').padEnd(8)} ${w.email.padEnd(24)} uid ${uid}  ${wageAction} ₹${w.monthlyWage} @ ${w.dailyHours}h`)
    } catch (e: unknown) {
      console.log(`FAILED   ${w.email.padEnd(24)} ${e instanceof Error ? e.message : e}`)
    }
  }

  // Enrolment takes BOTH: a User employed in the month (joinedOn, set above) and a WorkerWage row.
  // Neither alone is enough — a User with no wage row is invisible to the queue, grid and payout,
  // and a wage row for someone with no joinedOn is not on the roster either (enrolledWorkers()).
  const enrolled = await WorkerWage.countDocuments({ orgId: ORG_ID })
  console.log(`\nWorkerWage rows for ${ORG_ID}: ${enrolled}\n`)
  await mongoose.disconnect()
  process.exit(0)
}

main()
