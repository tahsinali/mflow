import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import User from '../models/User'

export const DEMO_ORG = 'millstory-demo'
export const DEMO_EMAIL = 'demo@millstory.in'
export const DEMO_ROLES = [
  'plant_manager', 'ops_manager', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'dispatcher',
]

export async function seedDemoOrg() {
  await Organization.findOneAndUpdate(
    { slug: DEMO_ORG },
    {
      name: 'MillStory Demo',
      slug: DEMO_ORG,
      type: 'platform_admin',
      productCategories: ['flour', 'spice', 'mix'],
      settings: {
        drumVolumeLitres: 50,
        weeklyMaintenanceDay: 'sunday',
        poEmailAddress: 'demo-po@millstory.in',
      },
    },
    { upsert: true },
  )

  for (let i = 1; i <= 10; i++) {
    await Equipment.findOneAndUpdate(
      { orgId: DEMO_ORG, machineNumber: i },
      {
        orgId: DEMO_ORG,
        name: `Mill ${i}`,
        machineNumber: i,
        type: 'stone_mill',
        stoneType: 'natural_granite',
        manufacturer: 'Millstory Custom',
      },
      { upsert: true },
    )
  }
}

export async function ensureDemoUser() {
  const { initializeApp, getApps } = await import('firebase-admin/app')
  const { getAuth } = await import('firebase-admin/auth')
  if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

  const password = process.env.DEMO_USER_PASSWORD || 'millstory-demo'
  let uid: string
  try {
    uid = (await getAuth().getUserByEmail(DEMO_EMAIL)).uid
  } catch {
    uid = (await getAuth().createUser({ email: DEMO_EMAIL, password, displayName: 'Demo User' })).uid
  }
  await getAuth().setCustomUserClaims(uid, {
    roles: DEMO_ROLES,
    role: 'plant_manager',
    orgId: DEMO_ORG,
    displayName: 'Demo User',
  })
  await User.findOneAndUpdate(
    { firebaseUid: uid },
    {
      orgId: DEMO_ORG,
      firebaseUid: uid,
      email: DEMO_EMAIL,
      displayName: 'Demo User',
      roles: DEMO_ROLES,
    },
    { upsert: true },
  )
}
