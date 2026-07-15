import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import Equipment from './models/Equipment'
import User from './models/User'
import ComplianceSchedule from './models/ComplianceSchedule'
import { advanceDue, istStartOfToday } from './services/compliance'

// Add a metal detector to the Equipment list and seed its monthly sensitivity-check schedule
// (assigned to the quality manager). Idempotent — safe to re-run.
// Run against prod with:  MONGODB_DB=mflow npx ts-node src/seed-metal-detector.ts
const ORG = process.env.SEED_ORG || 'millstory-bangalore'

async function main() {
  await connectDB()

  let eq = await Equipment.findOne({ orgId: ORG, type: 'metal_detector' })
  if (!eq) {
    eq = await Equipment.create({ orgId: ORG, name: 'Metal Detector', type: 'metal_detector', isActive: true })
    console.log(`  ✓ created Equipment: Metal Detector (${eq._id})`)
  } else {
    console.log(`  · Equipment already exists: ${eq.get('name')} (${eq._id})`)
  }

  const title = 'Metal detector — sensitivity check'
  const exists = await ComplianceSchedule.findOne({ orgId: ORG, type: 'maintenance', title }).lean()
  if (exists) {
    console.log('  · schedule already exists — nothing to do.')
  } else {
    const qm = await User.findOne({ orgId: ORG, roles: 'quality_manager', isActive: { $ne: false } } as any)
      .select('firebaseUid displayName').lean()
    await ComplianceSchedule.create({
      orgId: ORG, type: 'maintenance', title, frequency: 'monthly', equipmentId: eq._id,
      requiresVerify: false, active: true, createdBy: 'seed',
      nextDueAt: advanceDue(new Date(), 'monthly'), // next month, not "today"
      ...(qm ? { assignedTo: (qm as any).firebaseUid, assignedToName: (qm as any).displayName } : {}),
    })
    console.log(`  ✓ created schedule: [maintenance] ${title}${qm ? ` → ${(qm as any).displayName}` : ' (unassigned — no QM found)'}`)
  }

  await mongoose.disconnect()
  console.log('Done.')
}

main().catch(err => { console.error(err); process.exit(1) })
