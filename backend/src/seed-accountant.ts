import 'dotenv/config'
import crypto from 'crypto'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'

// Create (or refresh) the dedicated books login accounting@millstory.in with the money-capable
// `accountant` role. Idempotent: if the Firebase user already exists it only refreshes claims +
// membership (no new password). Unlike seed-users.ts this is MEANT to run against the live project.
// Run: npx ts-node src/seed-accountant.ts [orgSlug]   (default org: millstory-bangalore)

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function run() {
  await connectDB()
  const ORG_ID = process.argv[2] || 'millstory-bangalore'
  const email = 'accounting@millstory.in'
  const displayName = 'Accounting'
  const role = 'accountant'

  let uid = ''
  let password = ''
  try {
    const existing = await getAuth().getUserByEmail(email)
    uid = existing.uid
    console.log(`Firebase user already exists: ${email} (${uid}) — refreshing claims only`)
  } catch {
    password = crypto.randomBytes(12).toString('base64url')
    const fb = await getAuth().createUser({ email, password, displayName })
    uid = fb.uid
    console.log(`Created Firebase user: ${email}`)
    console.log(`  PASSWORD: ${password}`)
  }

  await getAuth().setCustomUserClaims(uid, { roles: [role], role, orgId: ORG_ID, displayName })
  await User.updateOne(
    { orgId: ORG_ID, firebaseUid: uid },
    { $set: { email, displayName, roles: [role] }, $setOnInsert: { orgId: ORG_ID, firebaseUid: uid } },
    { upsert: true },
  )
  console.log(`accountant ready on ${ORG_ID}.` + (password ? '' : ' (existing login — reset the password via Firebase console if unknown.)'))
  process.exit(0)
}

run()
