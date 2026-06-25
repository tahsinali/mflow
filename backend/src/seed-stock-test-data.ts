import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import PackTally from './models/PackTally'
import StockAdjustment from './models/StockAdjustment'
import ProductConfig from './models/ProductConfig'
import { createTasksForJob } from './services/taskEngine'
import { computeStock, projectShortfall } from './services/stock'

dotenv.config()
const ORG = process.argv[2] || 'millstory-bangalore'
const KG_PER_DRUM = 25

// Local noon `n` days from today (matches the date-only scheduling math).
function daysFromNow(n: number): Date {
  const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return d
}

interface JobSpec {
  variety: string
  product: string
  packG: number
  units: number
  client: string
  dispatch: number       // dispatch date = today + dispatch
  sievedDrums: number    // > 0 → log sub-lots (produced into the pool)
  sieveDone: boolean     // mark sieve run done (so it isn't counted as future supply)
  packedKg: number       // > 0 → set packedTotalKg + mark fill done (consumed)
  outsourced?: boolean   // vendor delivers ready-to-pack flour → inbound flow, no mill/sieve
}

// Scenario: Sharbati ends up SHORT within the horizon (demand outruns on-hand);
// Ragi is COVERED; plus a same-day RUSH job to exercise scheduling clamps.
const SPECS: JobSpec[] = [
  // Sharbati production job (sieved → +150 to pool; ships far out so its packing is out of window)
  { variety: 'sharbati', product: 'Sharbati Atta 1kg', packG: 1000, units: 100, client: 'Stock Build', dispatch: 7, sievedDrums: 6, sieveDone: true, packedKg: 0 },
  // Sharbati already packed (consumes 100 from the pool)
  { variety: 'sharbati', product: 'Sharbati Atta 400g', packG: 400, units: 250, client: 'Swiggy NOICE', dispatch: 1, sievedDrums: 0, sieveDone: true, packedKg: 100 },
  // Sharbati awaiting packing within horizon — flour already sieved, so pure demand (no fresh supply)
  { variety: 'sharbati', product: 'Sharbati Atta 5kg', packG: 5000, units: 16, client: 'FirstClub', dispatch: 2, sievedDrums: 0, sieveDone: true, packedKg: 0 },
  // Sharbati RUSH — dispatches today → upstream clamps to today, RUSH badge; pure demand
  { variety: 'sharbati', product: 'Sharbati Atta 1kg', packG: 1000, units: 50, client: 'Urgent PO', dispatch: 0, sievedDrums: 0, sieveDone: true, packedKg: 0 },

  // Ragi — sieved pool (+120), modest demand within horizon → covered
  { variety: 'ragi', product: 'Ragi Atta 1kg', packG: 1000, units: 100, client: 'Stock Build', dispatch: 6, sievedDrums: 2, sieveDone: true, packedKg: 0 },
  { variety: 'ragi', product: 'Ragi Atta 1kg', packG: 1000, units: 40, client: 'FirstClub', dispatch: 3, sievedDrums: 0, sieveDone: true, packedKg: 0 },

  // Outsourced Sharbati — vendor delivers ready-to-pack flour; inbound tasks left pending so you
  // can walk receive → incoming check → pack in the browser (OUTSOURCED badge, inbound scheduling).
  { variety: 'sharbati', product: 'Sharbati Atta 1kg', packG: 1000, units: 80, client: 'Outsourced PO', dispatch: 4, sievedDrums: 0, sieveDone: false, packedKg: 0, outsourced: true },
]

async function setTaskDone(jobId: mongoose.Types.ObjectId, taskType: string) {
  await Task.updateOne({ jobId, taskType }, { $set: { status: 'done', completedAt: new Date() } })
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)

  // Clean THIS seed's own prior jobs for a fresh slate. Scoped to createdBy: 'seed-stock' so a run
  // against a real org never deletes genuine production jobs (this seed stamps all its jobs so).
  const old = await ProductionJob.find({ orgId: ORG, createdBy: 'seed-stock' }).select('_id')
  const oldIds = old.map(j => j._id)
  await Promise.all([
    Task.deleteMany({ orgId: ORG, jobId: { $in: oldIds } }),
    SubLot.deleteMany({ orgId: ORG, jobId: { $in: oldIds } }),
    PackTally.deleteMany({ orgId: ORG, jobId: { $in: oldIds } }),
  ])
  await ProductionJob.deleteMany({ _id: { $in: oldIds } })
  await StockAdjustment.deleteMany({ orgId: ORG })

  // Ensure kgPerDrum config exists for the varieties used.
  for (const v of ['sharbati', 'ragi']) {
    await ProductConfig.updateOne(
      { orgId: ORG, productKey: v },
      { $setOnInsert: { kgPerDrum: KG_PER_DRUM, updatedBy: 'seed-stock' } },
      { upsert: true },
    )
  }

  for (const spec of SPECS) {
    const qty = (spec.units * spec.packG) / 1000  // flour kg target
    const job = await ProductionJob.create({
      orgId: ORG,
      product: spec.product,
      productCategory: 'flour',
      qty,
      unit: 'kg',
      priority: 'normal',
      deliveryDeadline: daysFromNow(spec.dispatch),
      clientName: spec.client,
      grainVariety: spec.variety,
      packSizeGrams: spec.packG,
      targetUnits: spec.units,
      packForm: 'pouch',
      outsourced: spec.outsourced ?? false,
      createdBy: 'seed-stock',
    })
    await createTasksForJob(String(job._id), ORG, 'flour')

    // Produced: log sub-lots for the flour put into the pool.
    if (spec.sievedDrums > 0) {
      await SubLot.create({
        orgId: ORG, jobId: job._id, index: 1,
        drumCount: spec.sievedDrums, quality: 'normal', status: 'pending', createdBy: 'seed-stock',
      })
    }
    // Mark the sieve run done so the job isn't counted as future supply in the projection.
    if (spec.sieveDone || spec.sievedDrums > 0) {
      await setTaskDone(job._id, 'siever_sieve_run')
    }

    // Consumed: set packed kg + mark fill done (so it isn't also counted as demand).
    if (spec.packedKg > 0) {
      await ProductionJob.updateOne({ _id: job._id }, { $set: { packedTotalKg: spec.packedKg } })
      await setTaskDone(job._id, 'packer_fill_pouches')
    }
  }

  // Simulate one prior outsourced receipt already in the Sharbati pool (tagged outsourced).
  await StockAdjustment.create({
    orgId: ORG, grainVariety: 'sharbati', deltaKg: 60,
    reason: 'outsourced_receipt', source: 'outsourced', createdBy: 'seed-stock',
  })

  // Report the resulting stock + projection.
  const stock = await computeStock(ORG)
  const projection = await projectShortfall(ORG, stock, 3)
  console.log(`\nSeeded ${SPECS.length} jobs for ${ORG}. Resulting stock:\n`)
  for (const v of Object.keys(stock).sort()) {
    const s = stock[v]
    const p = projection[v]
    console.log(`  ${v.padEnd(10)} on-hand ${Math.round(s.onHand)}kg  (produced ${Math.round(s.produced)} − packed ${Math.round(s.consumed)})  ` +
      (p?.shortfallDay ? `SHORT on ${p.shortfallDay}` : 'covered'))
    if (p?.points.length) console.log(`     projection: ${p.points.map(pt => `${pt.day.slice(5)}:${Math.round(pt.balance)}`).join('  ')}`)
  }
  console.log('')
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
