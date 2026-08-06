import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'

// One-off: rekey WorkerWage from free-text `workerName` onto `userId` (a Firebase uid), so a wage
// can join to the person whose punches earn it. Payroll cannot be built until this runs.
//
// Matching is by User.displayName, normalised (trimmed, collapsed whitespace, case-folded). Anything
// that does not match EXACTLY ONE active user is left untouched and REPORTED — never guessed. A
// wrong match here silently pays one worker another's salary, so an unresolved row is by far the
// better failure: the register still shows it, and a human fixes it in one edit.
//
// Idempotent: rows already carrying a userId are skipped, so a re-run only picks up what was
// hand-fixed since. Dry-run by default.
//
// Run:  MONGODB_DB=mflow npx ts-node src/migrate-worker-wages-to-users.ts millstory-bangalore
// Apply: MONGODB_DB=mflow npx ts-node src/migrate-worker-wages-to-users.ts millstory-bangalore --apply

const norm = (s: string) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

// Wage rows were typed by hand into a free-text field; MFlow accounts were created separately. The
// same person is spelled differently in the two places. Each mapping below was confirmed by Shobhit
// on 2026-08-06 against the org's user list — none is inferred by the script, because a wrong match
// pays one person another's salary permanently and invisibly.
//
// Keyed left = the string on the WorkerWage row, right = User.displayName.
const NAME_ALIASES: Record<string, string> = {
  'devi b': 'Devi',                    // ops_manager / inventory_manager / accountant
  'raja mani': 'Raja',                 // supervisor
  'anita': 'Anita Barik',              // packer
  'shoba': 'Shobha',                   // packer
  'basamma': 'Basama',                 // housekeeping
  'navrathan': 'Navratan',             // siever / packer
  'mallika arjuna': 'Malikarjun',      // housekeeping
}

/** The display name to match on: the alias if one is registered, otherwise the row's own name. */
const resolveName = (workerName: string): string => NAME_ALIASES[norm(workerName)] ?? workerName

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  const apply = process.argv.includes('--apply')
  await connectDB()

  // Read through the driver, not the model: these rows still carry the OLD shape (`workerName`,
  // no `userId`), which the rekeyed schema would strip on a .lean() projection.
  const col = mongoose.connection.collection('workerwages')
  const rows = await col.find({ orgId }).toArray()

  const users = await User.find({ orgId, isActive: true }).select('firebaseUid displayName').lean() as any[]
  const byName = new Map<string, any[]>()
  for (const u of users) {
    const k = norm(u.displayName)
    byName.set(k, [...(byName.get(k) ?? []), u])
  }

  const matched: string[] = []
  const ambiguous: string[] = []
  const unmatched: string[] = []
  let alreadyDone = 0

  for (const r of rows as any[]) {
    if (r.userId) { alreadyDone++; continue }
    const name = r.workerName ?? ''
    const hits = byName.get(norm(resolveName(name))) ?? []
    if (hits.length === 1) {
      const via = norm(resolveName(name)) === norm(name) ? '' : ' [alias]'
      matched.push(`${name} → ${hits[0].displayName} (${hits[0].firebaseUid})${via}`)
      if (apply) {
        // `workerName` is deliberately KEPT, not unset. Two reasons: it is the only record of what
        // the row originally said, which matters if a mapping is ever disputed; and leaving it means
        // the currently-deployed Worker Wages page (which renders workerName) keeps showing names
        // during the window between this migration and the code deploy. The rekeyed schema ignores
        // it. That also makes this migration reversible — $unset userId to undo.
        await col.updateOne(
          { _id: r._id },
          { $set: { userId: hits[0].firebaseUid, userName: hits[0].displayName, dailyHours: r.dailyHours ?? 8 } },
        )
      }
    } else if (hits.length > 1) {
      ambiguous.push(`${name} — ${hits.length} users share this name`)
    } else {
      unmatched.push(name)
    }
  }

  console.log(`\norg ${orgId}: ${rows.length} wage rows (${alreadyDone} already keyed on a user)`)
  console.log(`\n  matched (${matched.length})${apply ? ' — WRITTEN' : ' — dry run, nothing written'}:`)
  for (const m of matched) console.log(`    ${m}`)

  if (ambiguous.length) {
    console.log(`\n  AMBIGUOUS (${ambiguous.length}) — left untouched, resolve by hand:`)
    for (const a of ambiguous) console.log(`    ${a}`)
  }
  if (unmatched.length) {
    console.log(`\n  UNMATCHED (${unmatched.length}) — no active user with this display name:`)
    for (const u of unmatched) console.log(`    ${u}`)
    console.log('\n  Each needs an MFlow user created (or the name corrected to match one), then re-run.')
  }
  if (!apply && matched.length) console.log('\nRe-run with --apply to write.')

  // A leftover row is not a warning to scroll past — it is a worker who will be missing from every
  // payout until it is fixed. Exit non-zero so a scripted run can't report success over the top.
  const leftover = ambiguous.length + unmatched.length
  console.log(leftover ? `\n${leftover} row(s) still unresolved.\n` : '\nAll rows resolved.\n')
  process.exit(leftover ? 1 : 0)
}

run()
