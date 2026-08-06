import 'dotenv/config'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { connectDB } from './db'
import User from './models/User'
import { primaryRole } from './services/roles'

// Grants (or revokes) the `attendance_manager` role, in Mongo AND in the Firebase custom claims that
// actually gate the API — both, or the change silently doesn't take effect.
//
// Why the role exists: attendance used to be gated on `ops_manager`, which six people hold, most for
// unrelated reasons. Confirming attendance and approving overtime feeds straight into pay, so it is
// now granted explicitly to named people rather than inherited from seniority.
//
// NOTE: claims live in the ID token, so a granted user must refresh their token before it takes
// effect — sign out and back in, or wait for the ~1h automatic refresh.
//
// Run:   MONGODB_DB=mflow npx ts-node src/grant-attendance-role.ts
// Apply: MONGODB_DB=mflow npx ts-node src/grant-attendance-role.ts --apply
// Revoke a person: ... --apply --revoke sonu@millstory.in

const ROLE = 'attendance_manager'
const GRANT_TO = [
  'shobhit@millstory.in',
  'tahsin@millstory.in',
  'sonu@millstory.in',
  'raja@millstory.in',
]

async function run() {
  // Standalone scripts don't go through middleware/auth, so the admin app has to be created here.
  if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

  const orgId = process.argv[2]?.startsWith('--') ? 'millstory-bangalore' : (process.argv[2] || 'millstory-bangalore')
  const apply = process.argv.includes('--apply')
  const revokeIdx = process.argv.indexOf('--revoke')
  const revokeEmail = revokeIdx >= 0 ? process.argv[revokeIdx + 1] : null
  await connectDB()

  const users = await User.find({ orgId }).select('firebaseUid email displayName roles isActive').lean() as any[]
  const byEmail = new Map(users.map(u => [String(u.email).toLowerCase(), u]))

  const targets = revokeEmail ? [revokeEmail.toLowerCase()] : GRANT_TO.map(e => e.toLowerCase())
  const verb = revokeEmail ? 'REVOKE' : 'GRANT'
  console.log(`\norg ${orgId} · ${verb} ${ROLE}${apply ? '' : '  (dry run)'}\n`)

  let changed = 0
  for (const email of targets) {
    const u = byEmail.get(email)
    if (!u) { console.log(`  ${email}: NO SUCH USER — skipped`); continue }

    const current: string[] = u.roles ?? []
    const has = current.includes(ROLE)
    const next = revokeEmail ? current.filter(r => r !== ROLE) : (has ? current : [...current, ROLE])

    // A user must keep at least one role; the schema validator enforces it, but fail loudly here.
    if (!next.length) { console.log(`  ${u.displayName}: refusing to leave them with no roles`); continue }

    const mongoChanged = next.length !== current.length
    console.log(mongoChanged
      ? `  ${u.displayName} <${email}>: [${current.join(', ')}] → [${next.join(', ')}]`
      : `  ${u.displayName} <${email}>: roles already correct — re-syncing claims`)
    if (mongoChanged) changed++

    if (apply) {
      if (mongoChanged) await User.updateOne({ _id: u._id }, { $set: { roles: next } })
      // ALWAYS re-set the claims, even when Mongo needs no change. Mongo and Firebase are two
      // separate writes, and a run that dies between them leaves a user holding the role in the
      // database but not in the token that actually gates the API. Re-setting is idempotent, so an
      // unconditional sync is what makes this script able to repair its own partial run — which is
      // exactly what happened on 2026-08-06 when initializeApp was missing.
      await getAuth().setCustomUserClaims(u.firebaseUid, {
        roles: next, role: primaryRole(next), orgId, displayName: u.displayName,
      })
    }
  }

  // Who ends up holding it — the whole point is that this list stays short and intentional.
  const holders = (await User.find({ orgId, roles: ROLE, isActive: { $ne: false } })
    .select('displayName').lean() as any[]).map(u => u.displayName)
  console.log(`\n${ROLE} holders${apply ? '' : ' (before apply)'}: ${holders.length ? holders.join(', ') : '(none)'}`)
  if (!apply && changed) console.log('\nRe-run with --apply to write.')
  if (apply && changed) console.log('\nGranted users must sign out and back in for the new claim to reach their token.')
  console.log()
  process.exit(0)
}

run()
