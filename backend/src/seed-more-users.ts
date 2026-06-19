import 'dotenv/config'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'
import crypto from 'crypto'

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

function randomPassword(): string {
  return crypto.randomBytes(12).toString('base64url')
}

async function seed() {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: Do not run in production')
    process.exit(1)
  }
  await connectDB()
  const ORG_ID = 'millstory-bangalore'

  const users = [
    { email: 'inventory@millstory.in', displayName: 'Inventory', role: 'inventory_manager' },
    { email: 'siever@millstory.in', displayName: 'Siever', role: 'siever' },
    { email: 'packer@millstory.in', displayName: 'Packer', role: 'packer' },
    { email: 'dispatcher@millstory.in', displayName: 'Dispatcher', role: 'dispatcher' },
  ] as const

  for (const u of users) {
    try {
      const password = randomPassword()
      const fb = await getAuth().createUser({ email: u.email, password, displayName: u.displayName })
      await getAuth().setCustomUserClaims(fb.uid, { roles: [u.role], role: u.role, orgId: ORG_ID, displayName: u.displayName })
      await User.create({ orgId: ORG_ID, firebaseUid: fb.uid, email: u.email, displayName: u.displayName, roles: [u.role] })
      console.log(`Created: ${u.email}  password: ${password}`)
    } catch (e: unknown) {
      console.log(`Skip ${u.email}: ${e instanceof Error ? e.message : e}`)
    }
  }
  process.exit(0)
}

seed()
