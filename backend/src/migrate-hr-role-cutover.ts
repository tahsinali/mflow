import 'dotenv/config'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'
import { primaryRole } from './services/roles'

// One-off cutover for the 'hr' role launch (2026-08-18):
//   1. Grant 'hr' to devi@millstory.in (kept alongside her existing accountant/analyst roles —
//      those still gate her general money access elsewhere in the app; 'hr' is what unlocks
//      HR-Ops wages/attendance for her specifically).
//   2. Strip the retired 'attendance_manager' role from every holder. Nobody loses attendance
//      access from this: all four current holders already carry plant_manager/ops_manager/
//      supervisor/inventory_manager, which ATTENDANCE_MANAGEMENT_ROLES covers directly.
//
// Updates BOTH Mongo (User.roles) and the Firebase custom claim (roles/role) — a role change is
// only live once both agree, and affected users must sign out/in (or wait ~1h for token refresh).
//
// Dry-run by default; pass --apply to write.
//
// Run against prod:
//   MONGODB_DB=mflow npx ts-node src/migrate-hr-role-cutover.ts          (dry run)
//   MONGODB_DB=mflow npx ts-node src/migrate-hr-role-cutover.ts --apply  (writes)

const GRANT_HR_TO = ['devi@millstory.in']
const APPLY = process.argv.includes('--apply')

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function main() {
  await connectDB()

  const claimsFor = (roles: string[], orgId: string, displayName: string) =>
    ({ roles, role: primaryRole(roles), orgId, displayName })

  console.log(APPLY ? '--- APPLYING ---' : '--- DRY RUN (pass --apply to write) ---')

  // 1. Grant 'hr'
  for (const email of GRANT_HR_TO) {
    const u = await User.findOne({ email })
    if (!u) { console.log(`SKIP ${email}: no such user`); continue }
    const before: string[] = u.get('roles') ?? []
    if (before.includes('hr')) { console.log(`SKIP ${email}: already has 'hr'`); continue }
    const after = [...before, 'hr']
    console.log(`${email}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    if (APPLY) {
      u.set('roles', after)
      await u.save()
      await getAuth().setCustomUserClaims(u.get('firebaseUid'), claimsFor(after, u.get('orgId'), u.get('displayName')))
    }
  }

  // 2. Strip retired 'attendance_manager'
  const holders = await User.find({ roles: 'attendance_manager' } as any)
  for (const u of holders) {
    const before: string[] = u.get('roles') ?? []
    const after = before.filter(r => r !== 'attendance_manager')
    console.log(`${u.get('email')}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    if (APPLY) {
      u.set('roles', after)
      await u.save()
      await getAuth().setCustomUserClaims(u.get('firebaseUid'), claimsFor(after, u.get('orgId'), u.get('displayName')))
    }
  }

  console.log(APPLY ? '\nDone.' : '\nDry run complete — re-run with --apply to write.')
  process.exit(0)
}

main()
