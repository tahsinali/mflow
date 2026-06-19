import 'dotenv/config'
import crypto from 'crypto'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

function randomPassword(): string {
  return crypto.randomBytes(12).toString('base64url')
}

async function seed() {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: Do not run seed-users.ts in production')
    process.exit(1)
  }

  await connectDB()
  const ORG_ID = 'millstory-bangalore'

  const users = [
    { email: 'tahsin@millstory.in', displayName: 'Tahsin', role: 'plant_manager' },
    { email: 'shobhit@millstory.in', displayName: 'Shobhit', role: 'ops_manager' },
    { email: 'vedika@millstory.in', displayName: 'Vedika', role: 'quality_manager' },
    { email: 'sonu@millstory.in', displayName: 'Sonu', role: 'supervisor' },
    { email: 'raja@millstory.in', displayName: 'Raja', role: 'supervisor' },
    { email: 'miller@millstory.in', displayName: 'Miller', role: 'miller' },
  ] as const

  for (const u of users) {
    try {
      const password = randomPassword()
      const fb = await getAuth().createUser({ email: u.email, password, displayName: u.displayName })
      await getAuth().setCustomUserClaims(fb.uid, { roles: [u.role], role: u.role, orgId: ORG_ID, displayName: u.displayName })
      await User.create({ orgId: ORG_ID, firebaseUid: fb.uid, email: u.email, displayName: u.displayName, roles: [u.role] })
      console.log(`Created: ${u.email}  password: ${password}`)
    } catch (e: any) {
      console.log(`Skip ${u.email}: ${e.message}`)
    }
  }
  process.exit(0)
}

seed()
