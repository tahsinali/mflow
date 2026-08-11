import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import User from './models/User'
import { generateLoginCode } from './services/loginCode'

// One-off, idempotent: give every user in an org a 4-digit floor login code if they don't already
// have one. Safe to run in prod and safe to re-run — it only fills in a missing `loginCode` and
// never touches PINs (a worker/admin sets the PIN separately before the code path works for them).
// Scoped by orgId per repo convention. Usage:
//   cd backend && npx ts-node src/backfill-login-codes.ts [orgId]
async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()

  const users = await User.find({ orgId, $or: [{ loginCode: { $exists: false } }, { loginCode: null }] })
    .select('displayName email loginCode').sort({ displayName: 1 })

  if (!users.length) {
    console.log(`No users in "${orgId}" need a login code — everyone already has one.`)
    await mongoose.disconnect()
    return
  }

  console.log(`Assigning login codes to ${users.length} user(s) in "${orgId}":\n`)
  for (const u of users) {
    const loginCode = await generateLoginCode()
    await User.updateOne({ _id: u._id }, { $set: { loginCode } })
    console.log(`  ${loginCode}   ${u.get('displayName')} <${u.get('email')}>`)
  }
  console.log(`\nDone. Hand each person their code; then set a PIN per user (Users & Roles → Set PIN)`)
  console.log(`or let them set their own (Change PIN). The code path only works once a PIN is set.`)
  await mongoose.disconnect()
}

run().catch(err => { console.error(err); process.exit(1) })
