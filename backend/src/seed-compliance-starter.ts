import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import ComplianceSchedule from './models/ComplianceSchedule'
import Equipment from './models/Equipment'
import User from './models/User'
import { advanceDue, istStartOfToday } from './services/compliance'

// Seed a handful of realistic starter compliance schedules for MillStory Bangalore so the pages
// aren't empty on first open. Idempotent: skips any (orgId, type, title) that already exists.
// Defensive: if a role / machine isn't found, the schedule is created unassigned rather than failing.
// Run against prod with:  MONGODB_DB=mflow npx ts-node src/seed-compliance-starter.ts
const ORG = process.env.SEED_ORG || 'millstory-bangalore'

async function firstUidWithRole(role: string): Promise<{ uid: string; name: string } | null> {
  const u = await User.findOne({ orgId: ORG, roles: role, isActive: { $ne: false } } as any)
    .select('firebaseUid displayName').lean()
  return u ? { uid: (u as any).firebaseUid, name: (u as any).displayName } : null
}
async function firstEquipmentOfType(type: string): Promise<string | null> {
  const e = await Equipment.findOne({ orgId: ORG, type } as any).select('_id').lean()
  return e ? String((e as any)._id) : null
}

async function ensure(row: any) {
  const exists = await ComplianceSchedule.findOne({ orgId: ORG, type: row.type, title: row.title }).lean()
  if (exists) { console.log(`  · skip (exists): ${row.title}`); return }
  const start = istStartOfToday()
  await ComplianceSchedule.create({
    orgId: ORG, active: true, createdBy: 'seed', nextDueAt: start, ...row,
  })
  console.log(`  ✓ created: [${row.type}] ${row.title}`)
}

async function main() {
  await connectDB()
  console.log(`Seeding compliance starter schedules for "${ORG}"…`)

  const packer = await firstUidWithRole('packer')
  const miller = await firstUidWithRole('miller')
  const qm = await firstUidWithRole('quality_manager')
  const sup = await firstUidWithRole('supervisor')

  const stoneMill = await firstEquipmentOfType('stone_mill')
  const detector = await firstEquipmentOfType('metal_detector')

  const assign = (u: { uid: string; name: string } | null) =>
    u ? { assignedTo: u.uid, assignedToName: u.name } : {}

  // Hygiene — daily cleaning by a packer, verified.
  await ensure({ type: 'hygiene', title: 'Packing hall floor — daily clean', target: 'Packing hall', frequency: 'daily', requiresVerify: true, ...assign(packer) })
  await ensure({ type: 'hygiene', title: 'Sifter zone — end-of-shift clean', target: 'Sifter zone', frequency: 'daily', requiresVerify: true, ...assign(packer) })
  await ensure({ type: 'hygiene', title: 'Handwash stations — sanitiser check', target: 'Handwash stations', frequency: 'daily', ...assign(packer) })

  // Maintenance — mill PM (quarterly) + detector calibration (monthly, QM).
  await ensure({ type: 'maintenance', title: 'Stone mill — stone dressing check', frequency: 'quarterly', ...(stoneMill ? { equipmentId: stoneMill } : {}), ...assign(miller) })
  if (detector)
    await ensure({ type: 'maintenance', title: 'Metal detector — sensitivity check', frequency: 'monthly', equipmentId: detector, ...assign(qm) })

  // Pest — monthly contracted station service (supervisor signs off).
  await ensure({ type: 'pest', title: 'Contracted pest station service', target: '12 bait stations', frequency: 'monthly', requiresVerify: true, ...assign(sup) })

  // Nudge the monthly/quarterly ones off "today" so they don't all read as due immediately;
  // dailies stay due today so the floor sees them right away.
  const now = new Date()
  for (const title of ['Stone mill — stone dressing check', 'Metal detector — sensitivity check', 'Contracted pest station service']) {
    const s = await ComplianceSchedule.findOne({ orgId: ORG, title })
    if (s && new Date(s.get('nextDueAt')).getTime() <= istStartOfToday().getTime()) {
      s.set('nextDueAt', advanceDue(now, s.get('frequency'), s.get('intervalDays')))
      await s.save()
    }
  }

  const total = await ComplianceSchedule.countDocuments({ orgId: ORG, active: true })
  console.log(`Done. ${total} active schedules for ${ORG}.`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
