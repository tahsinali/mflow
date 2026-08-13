import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'

// One-off: strip the RETIRED packer skills `sealing` and `cartoning` from every user in an org.
//
// Why this is needed: the Pack card went to 3 steps and those two skills were retired from
// services/skills.ts SKILLS. But the User model enum still STORES them, so old accounts kept the
// values. The skills admin route (PATCH /users/:id/skills) validates the whole payload against the
// current 4-skill SKILLS list and 400s on any retired value — and the admin UI seeds its edit draft
// from the stored skills while showing no chip for the retired ones. Net effect: any worker still
// carrying sealing/cartoning cannot have their skills edited AT ALL (every save 400s `invalid_skills`),
// with no visible cause. Removing the dead values unblocks editing. They carry no task mapping and no
// gate, so removal is functionally inert.
//
// Idempotent: a re-run over already-clean users matches nothing. Dry-run by default.
//
// Run:   MONGODB_DB=mflow npx ts-node src/cleanup-retired-skills.ts millstory-bangalore
// Apply: MONGODB_DB=mflow npx ts-node src/cleanup-retired-skills.ts millstory-bangalore --apply

const RETIRED = ['sealing', 'cartoning']

async function main() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId) {
    console.error('Usage: MONGODB_DB=mflow npx ts-node src/cleanup-retired-skills.ts <orgId> [--apply]')
    process.exit(1)
  }

  await connectDB()

  const affected = await User.find({ orgId, skills: { $in: RETIRED } } as any)
    .select('displayName roles skills').lean()

  if (affected.length === 0) {
    console.log(`No users in org "${orgId}" carry retired skills — nothing to do.`)
    await mongoose.disconnect()
    return
  }

  console.log(`${affected.length} user(s) in org "${orgId}" carry retired skills:`)
  for (const u of affected) {
    const kept = (u.skills as string[]).filter(s => !RETIRED.includes(s))
    console.log(`  ${u.displayName} [${(u.roles as string[]).join(', ')}]: `
      + `${(u.skills as string[]).join(', ')}  →  ${kept.length ? kept.join(', ') : '(none)'}`)
  }

  if (!apply) {
    console.log('\nDRY RUN — re-run with --apply to write these changes.')
    await mongoose.disconnect()
    return
  }

  const res = await User.updateMany(
    { orgId, skills: { $in: RETIRED } } as any,
    { $pull: { skills: { $in: RETIRED } } } as any,
  )
  console.log(`\nApplied. Modified ${res.modifiedCount} user(s).`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
