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
// Named explicitly (audited via a dry run 2026-08-18), NOT discovered by re-querying
// `roles: 'attendance_manager'` at apply time — once a user's Mongo doc is fixed, that query stops
// finding them, so a claims-only retry after a partial failure would silently skip them.
const STRIP_ATTENDANCE_MANAGER_FROM = ['tahsin@millstory.in', 'shobhit@millstory.in', 'sonu@millstory.in', 'raja@millstory.in']
const APPLY = process.argv.includes('--apply')

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function main() {
  await connectDB()

  const claimsFor = (roles: string[], orgId: string, displayName: string) =>
    ({ roles, role: primaryRole(roles), orgId, displayName })

  console.log(APPLY ? '--- APPLYING ---' : '--- DRY RUN (pass --apply to write) ---')
  const failures: string[] = []

  // 1. Grant 'hr'. Always re-pushes the Firebase claim even if Mongo already has 'hr' (idempotent
  // after a partial failure — e.g. Mongo write succeeds, then the Firebase call throws on an
  // expired ADC token: a bare retry must not skip the claim just because Mongo looks done). Each
  // user is wrapped in try/catch so one Firebase failure doesn't abort the whole run and leave
  // later users' Mongo docs untouched.
  for (const email of GRANT_HR_TO) {
    const u = await User.findOne({ email })
    if (!u) { console.log(`SKIP ${email}: no such user`); continue }
    const before: string[] = u.get('roles') ?? []
    const after = before.includes('hr') ? before : [...before, 'hr']
    console.log(`${email}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    if (APPLY) {
      try {
        if (!before.includes('hr')) { u.set('roles', after); await u.save() }
        await getAuth().setCustomUserClaims(u.get('firebaseUid'), claimsFor(after, u.get('orgId'), u.get('displayName')))
      } catch (e: unknown) {
        console.error(`  FAILED ${email}: ${e instanceof Error ? e.message : e}`)
        failures.push(email)
      }
    }
  }

  // 2. Strip retired 'attendance_manager'. Always re-pushes the claim to match current Mongo
  // roles, same reasoning as step 1 — a user already fixed in Mongo must still get their claim
  // retried if it failed last time.
  for (const email of STRIP_ATTENDANCE_MANAGER_FROM) {
    const u = await User.findOne({ email })
    if (!u) { console.log(`SKIP ${email}: no such user`); continue }
    const before: string[] = u.get('roles') ?? []
    const after = before.filter(r => r !== 'attendance_manager')
    console.log(`${email}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    if (APPLY) {
      try {
        if (before.includes('attendance_manager')) { u.set('roles', after); await u.save() }
        await getAuth().setCustomUserClaims(u.get('firebaseUid'), claimsFor(after, u.get('orgId'), u.get('displayName')))
      } catch (e: unknown) {
        console.error(`  FAILED ${email}: ${e instanceof Error ? e.message : e}`)
        failures.push(email)
      }
    }
  }

  if (APPLY && failures.length) {
    console.log(`\n${failures.length} user(s) failed — Mongo may be ahead of Firebase for these; re-run --apply once fixed: ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log(APPLY ? '\nDone.' : '\nDry run complete — re-run with --apply to write.')
  process.exit(0)
}

main()
