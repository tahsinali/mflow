// Demo seed to make Plan B (checkout) + Plan B2 (lot-level FEFO trace) visibly testable on the
// besan line in the millstory-demo org. The generic demo seed stocks flour via found-stock
// adjustments (no milled SubLots) and has only ONE besan job at the fill step — so neither the
// lot-level draw nor the checkout subtraction can be seen. This seed adds:
//   • a besan SubLot POOL (real milled lots) so a fill draws specific lots → trace populates
//   • a SECOND besan fill job (BSN-2) staged ready, sized so starting its fill tips SH-D3 short
//   • neutralises besan's existing found-stock so the pool is exactly the SubLots (tight enough
//     that checkout is observable as an amber shortage warning)
//
// Run:  cd backend && npx ts-node src/seed-besan-checkout-demo.ts   (idempotent; org-scoped, isolated)

import 'dotenv/config'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import StockAdjustment from './models/StockAdjustment'
import { computeStock } from './services/stock'
import { createTasksForJob } from './services/taskEngine'

const ORG = 'millstory-demo'
const TAG = 'besan-pool-seed'

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  const ids = jobs.map(j => j._id)
  await Task.deleteMany({ jobId: { $in: ids } })
  await SubLot.deleteMany({ jobId: { $in: ids } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
  await StockAdjustment.deleteMany({ orgId: ORG, source: TAG })
}

async function main() {
  await connectDB()
  console.log(`Seeding besan checkout/trace demo into "${ORG}" …`)
  await cleanup()

  // besan config (need kgPerDrum so SubLots count as produced flour).
  await ProductConfig.findOneAndUpdate(
    { orgId: ORG, productKey: 'besan' },
    { $setOnInsert: { kgPerDrum: 50, updatedBy: TAG } },
    { upsert: true },
  )
  const besanCfg = await ProductConfig.findOne({ orgId: ORG, productKey: 'besan' }).select('kgPerDrum').lean()
  const kgPerDrum = Number(besanCfg?.kgPerDrum) || 50

  // Two fresh besan fill jobs (NOT SH-D3 — the demo seed pre-tallies SH-D3's fill, so its remaining
  // is 0 and it can never show a flour shortage). Each needs 120 kg; pool 150 kg covers ONE but not
  // both, so starting one job's fill tips the other short → the checkout subtraction becomes visible.
  const packG = 500
  const units = 240                                // demand per job = 240 × 500g = 120 kg
  const pool = 150                                 // one job fits (150 ≥ 120); two don't (240 > 150)

  // Neutralise besan's found-stock so the pool == exactly the SubLots we add (tight enough for checkout).
  const before = await computeStock(ORG)
  const cur = before['besan']?.onHand ?? 0
  if (cur !== 0) {
    await StockAdjustment.create({ orgId: ORG, grainVariety: 'besan', deltaKg: -cur, reason: 'correction', source: TAG, createdBy: TAG })
  }

  // Producing job + SubLots = the besan pool (pure producer: no tasks, so nothing consumes it).
  const prod = await ProductionJob.create({
    orgId: ORG, product: 'Besan pool stock (demo)', productCategory: 'flour', qty: pool, unit: 'kg',
    status: 'completed', shortId: 'BSN-P', grainVariety: 'besan',
    deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: TAG,
  })
  const drumsHalf = (pool / 2) / kgPerDrum
  await SubLot.create([
    { orgId: ORG, jobId: prod._id, index: 1, drumCount: drumsHalf, quality: 'normal', status: 'released', createdBy: TAG },
    { orgId: ORG, jobId: prod._id, index: 2, drumCount: drumsHalf, quality: 'normal', status: 'released', createdBy: TAG },
  ])

  // Two fill jobs (no clientSku → flour-only availability, keeps the checkout demo clean), each staged
  // so its packer_fill_pouches is READY.
  const made: string[] = []
  for (const short of ['BSN-2', 'BSN-3']) {
    const j = await ProductionJob.create({
      orgId: ORG, product: `Besan 500g (${short})`, productCategory: 'flour', qty: units * packG / 1000, unit: 'kg',
      status: 'pending', shortId: short, grainVariety: 'besan', packSizeGrams: packG, targetUnits: units, packForm: 'pouch',
      deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: TAG,
    })
    await createTasksForJob(String(j._id), ORG, 'flour')
    const tasks = await Task.find({ orgId: ORG, jobId: j._id })
    for (const t of tasks) {
      if (t.get('taskType') === 'packer_fill_pouches') { t.set('status', 'ready'); t.set('readyAt', new Date()) }
      else if ((t.get('sequence') as number) < 23) { t.set('status', 'done'); t.set('completedAt', new Date()) }
      await t.save()
    }
    made.push(short)
  }

  const after = await computeStock(ORG)
  console.log('\n✅ Besan checkout/trace demo seeded.')
  console.log(`   besan pool (on-hand): ${after['besan']?.onHand} kg  (all in SubLots on BSN-P: 2 lots × ${pool / 2} kg)`)
  console.log(`   Fill jobs:            ${made.join(', ')} — each ${units} units × ${packG}g = ${units * packG / 1000} kg, fill = READY`)
  console.log('\nTest CHECKOUT (Plan B):')
  console.log('  1. Open BSN-2 → Fill Pouches — NO shortage warning (pool 150 ≥ its 120 kg).')
  console.log('  2. Start BSN-3 → Fill Pouches and leave it in progress.')
  console.log('  3. Re-open BSN-2 Fill — now "⚠ Short: besan (−90)": BSN-3 checked out 120 kg of the 150 pool.')
  console.log('\nTest LOT TRACE (Plan B2):')
  console.log('  4. Complete a besan fill (log its units) → open that job\'s Trace → "flour drawn from" lists')
  console.log('     BSN-P\'s lot(s) FEFO (oldest first, spanning both 75 kg lots); BSN-P trace shows "drawn by".')
  process.exit(0)
}

main().catch(err => { console.error(err); process.exit(1) })
