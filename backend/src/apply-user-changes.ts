import 'dotenv/config'
import crypto from 'crypto'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'

// One-off: apply user changes to LIVE data (seed scripts skip existing users).
//  1. Raja: miller -> supervisor (supervisor #2)
//  2. Create miller@millstory.in with the miller role
//
// Run (from backend/, in a terminal with Firebase ADC configured):
//   npx ts-node src/apply-user-changes.ts
//
// Safe to re-run. Affected users must sign out/in to refresh their role claim.

const ORG_ID = 'millstory-bangalore'

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

function randomPassword(): string {
  return crypto.randomBytes(12).toString('base64url')
}

async function run() {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: refusing to run with NODE_ENV=production')
    process.exit(1)
  }
  await connectDB()

  // 1. Raja -> supervisor
  try {
    const raja = await getAuth().getUserByEmail('raja@millstory.in')
    await getAuth().setCustomUserClaims(raja.uid, {
      role: 'supervisor',
      orgId: ORG_ID,
      displayName: 'Raja',
    })
    await User.updateOne({ email: 'raja@millstory.in' }, { $set: { role: 'supervisor' } })
    console.log('Raja -> supervisor (claims + Mongo updated)')
  } catch (e: any) {
    console.log(`FAILED updating raja: ${e.message}`)
  }

  // 2. Create miller@millstory.in (miller)
  try {
    let uid: string
    let createdPassword: string | null = null
    try {
      const existing = await getAuth().getUserByEmail('miller@millstory.in')
      uid = existing.uid
      console.log('miller@millstory.in already exists in Auth — reusing, password unchanged')
    } catch {
      const password = randomPassword()
      const fb = await getAuth().createUser({
        email: 'miller@millstory.in',
        password,
        displayName: 'Miller',
      })
      uid = fb.uid
      createdPassword = password
    }
    await getAuth().setCustomUserClaims(uid, { role: 'miller', orgId: ORG_ID, displayName: 'Miller' })
    await User.findOneAndUpdate(
      { email: 'miller@millstory.in' },
      { orgId: ORG_ID, firebaseUid: uid, email: 'miller@millstory.in', displayName: 'Miller', role: 'miller' },
      { upsert: true }
    )
    if (createdPassword) {
      console.log(`Created miller@millstory.in  password: ${createdPassword}`)
    } else {
      console.log('miller@millstory.in claims + Mongo ensured')
    }
  } catch (e: any) {
    console.log(`FAILED creating miller user: ${e.message}`)
  }

  console.log('\nDone. Raja must sign out/in to pick up the supervisor role.')
  process.exit(0)
}

run().catch((e) => {
  console.error('Error:', e)
  process.exit(1)
})
