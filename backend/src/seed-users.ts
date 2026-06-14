import 'dotenv/config'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function seed() {
  await connectDB()
  const ORG_ID = 'millstory-noida'

  const users: Array<{
    email: string
    password: string
    displayName: string
    role: 'plant_manager' | 'ops_manager' | 'quality_manager' | 'supervisor' | 'miller'
  }> = [
    { email: 'tahsin@millstory.in', password: 'change-me-1', displayName: 'Tahsin', role: 'plant_manager' },
    { email: 'shobhit@millstory.in', password: 'change-me-2', displayName: 'Shobhit', role: 'ops_manager' },
    { email: 'vedika@millstory.in', password: 'change-me-3', displayName: 'Vedika', role: 'quality_manager' },
    { email: 'sonu@millstory.in', password: 'change-me-4', displayName: 'Sonu', role: 'supervisor' },
    { email: 'raja@millstory.in', password: 'change-me-5', displayName: 'Raja', role: 'miller' },
  ]

  for (const u of users) {
    try {
      const fb = await getAuth().createUser({ email: u.email, password: u.password, displayName: u.displayName })
      await getAuth().setCustomUserClaims(fb.uid, { role: u.role, orgId: ORG_ID, displayName: u.displayName })
      await User.create({ orgId: ORG_ID, firebaseUid: fb.uid, email: u.email, displayName: u.displayName, role: u.role })
      console.log(`Created: ${u.email}`)
    } catch (e: any) {
      console.log(`Skip ${u.email}: ${e.message}`)
    }
  }
  process.exit(0)
}

seed()
