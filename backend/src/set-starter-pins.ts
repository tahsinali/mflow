import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'
import { hashPin } from './services/pinHash'

// One-off, idempotent: give floor workers a STARTER PIN equal to their own login code, so the
// code-login path works for everyone the moment their code is handed out. They change it later
// (Change password → Login PIN) or an admin resets it.
//
// Deliberate carve-outs:
//  - Skips money-access roles (plant_manager / accountant): a PIN equal to a written-down code
//    collapses the two-secret model, which is unacceptable on an account that can see ₹. Those set
//    a distinct PIN themselves, or just use email login.
//  - Never overwrites an existing PIN (only fills where pinHash is absent).
//  - Only users that already have a loginCode (run backfill-login-codes.ts first).
// Scoped by orgId. Usage:  MONGODB_DB=mflow npx ts-node src/set-starter-pins.ts [orgId]
const MONEY_ROLES = ['plant_manager', 'accountant']

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()

  const users = await User.find({ orgId, loginCode: { $exists: true, $ne: null } })
    .select('+pinHash displayName email roles loginCode isActive').sort({ displayName: 1 })

  let set = 0
  const skippedMoney: string[] = []
  const skippedHasPin: string[] = []
  for (const u of users) {
    const roles = (u.get('roles') as string[]) ?? []
    if (roles.some(r => MONEY_ROLES.includes(r))) { skippedMoney.push(u.get('displayName')); continue }
    if (u.get('pinHash')) { skippedHasPin.push(u.get('displayName')); continue }
    await User.updateOne({ _id: u._id },
      { $set: { pinHash: hashPin(String(u.get('loginCode'))), pinFailedAttempts: 0 }, $unset: { pinLockedUntil: '' } })
    console.log(`  PIN=${u.get('loginCode')}  ${u.get('displayName')} <${u.get('email')}>`)
    set++
  }

  console.log(`\nStarter PIN (= login code) set for ${set} user(s) in "${orgId}".`)
  if (skippedMoney.length) console.log(`Skipped ${skippedMoney.length} money-access account(s) — set a distinct PIN or use email: ${skippedMoney.join(', ')}`)
  if (skippedHasPin.length) console.log(`Skipped ${skippedHasPin.length} that already had a PIN: ${skippedHasPin.join(', ')}`)
  console.log(`\nTell everyone: your PIN starts the same as your login code — change it in Change password → Login PIN.`)
  await mongoose.disconnect()
}

run().catch(err => { console.error(err); process.exit(1) })
