import 'dotenv/config'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import Organization from './models/Organization'
import User from './models/User'
import Equipment from './models/Equipment'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'

// One-off migration: rename an org's id (slug) everywhere it is stored.
// orgId is the Organization `slug` and is duplicated as the `orgId` string on
// User / Equipment / ProductionJob / Task docs AND as a Firebase custom claim
// on every user. This script updates all of them.
//
// Run (from backend/, in a terminal with Firebase ADC configured):
//   npx ts-node src/migrate-org-rename.ts
//
// After running, every affected user must SIGN OUT and back in so their ID
// token carries the new orgId claim. Stale RTDB data under timers/<OLD_ORG>
// is not touched — delete it by hand in the Firebase console if you want.

const OLD_ORG = 'millstory-noida'
const NEW_ORG = 'millstory-bangalore'
const NEW_ORG_NAME = 'MillStory Bangalore'

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function migrate() {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: refusing to run org migration with NODE_ENV=production')
    process.exit(1)
  }

  await connectDB()
  console.log(`Migrating org "${OLD_ORG}" -> "${NEW_ORG}"\n`)

  // 1. Firebase custom claims — rewrite each affected user's claims.
  //    Source role/displayName from the Mongo User doc (authoritative seed data).
  const users = await User.find({ orgId: OLD_ORG })
  console.log(`Found ${users.length} users to re-claim in Firebase Auth`)
  let claimOk = 0
  for (const u of users) {
    try {
      await getAuth().setCustomUserClaims(u.firebaseUid, {
        roles: u.roles,
        role: u.roles[0],
        orgId: NEW_ORG,
        displayName: u.displayName,
      })
      claimOk++
      console.log(`  claims updated: ${u.email}`)
    } catch (e: any) {
      console.log(`  FAILED claims for ${u.email}: ${e.message}`)
    }
  }
  console.log(`Firebase claims updated: ${claimOk}/${users.length}\n`)

  // 2. MongoDB — the org document (slug + name) and every doc carrying orgId.
  const org = await Organization.updateOne(
    { slug: OLD_ORG },
    { $set: { slug: NEW_ORG, name: NEW_ORG_NAME } }
  )
  console.log(`Organization slug/name: matched ${org.matchedCount}, modified ${org.modifiedCount}`)

  const filter = { orgId: OLD_ORG }
  const update = { $set: { orgId: NEW_ORG } }
  const usersRes = await User.updateMany(filter, update)
  console.log(`User.orgId: matched ${usersRes.matchedCount}, modified ${usersRes.modifiedCount}`)
  const equipRes = await Equipment.updateMany(filter, update)
  console.log(`Equipment.orgId: matched ${equipRes.matchedCount}, modified ${equipRes.modifiedCount}`)
  const jobRes = await ProductionJob.updateMany(filter, update)
  console.log(`ProductionJob.orgId: matched ${jobRes.matchedCount}, modified ${jobRes.modifiedCount}`)
  const taskRes = await Task.updateMany(filter, update)
  console.log(`Task.orgId: matched ${taskRes.matchedCount}, modified ${taskRes.modifiedCount}`)

  console.log('\nDone. NEXT STEPS:')
  console.log('  1. Sign out and back in on every device (refreshes the orgId token claim).')
  console.log(`  2. Optionally delete stale RTDB node: timers/${OLD_ORG}`)
  process.exit(0)
}

migrate().catch((e) => {
  console.error('Migration error:', e)
  process.exit(1)
})
