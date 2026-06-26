import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ProductionJob from './models/ProductionJob'
import RawMaterialLedger from './models/RawMaterialLedger'
import { consumeInHouseMilling } from './services/rawConsumption'

dotenv.config()

// Backfill grain consumption for in_house jobs that milled grain but never recorded a consumption
// ledger row — the 2026-06-26 'direct'-mapping regression: any in_house variety with a configured 1:1
// product→raw mapping (sharbati/ragi/jowar/…) silently skipped consumption. consumeInHouseMilling is
// idempotent + validates declared lots, so replaying it here either (a) debits the declared open lot,
// or (b) emits a stock_discrepancy flag if the lot is now closed/missing — never a double-debit.
//
// DRY-RUN BY DEFAULT. Usage:
//   npx ts-node src/backfill-grain-consumption.ts <orgSlug>            # report only
//   npx ts-node src/backfill-grain-consumption.ts <orgSlug> --apply    # actually consume
const ORG = process.argv[2] || 'millstory-bangalore'
const APPLY = process.argv.includes('--apply')
const SYS_UID = 'backfill-grain-consumption'

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)

  // in_house jobs that actually milled something.
  const jobs = await ProductionJob.find({ orgId: ORG, productionMode: 'in_house', milledTotalKg: { $gt: 0 } })
    .select('_id grainVariety milledTotalKg status shortId poNumber').lean()

  const missing: typeof jobs = []
  for (const j of jobs) {
    const has = await RawMaterialLedger.exists({ orgId: ORG, jobId: j._id, reason: 'consumption' })
    if (!has) missing.push(j)
  }

  console.log(`Org ${ORG}: ${jobs.length} in_house milled jobs, ${missing.length} with NO consumption ledger.`)
  for (const j of missing) {
    console.log(`  ${j.shortId ?? j._id} (${j.poNumber ?? '—'}) ${j.grainVariety} — milled ${j.milledTotalKg} kg, status ${j.status}`)
  }

  if (!APPLY) {
    console.log(`\nDRY-RUN — no changes written. Re-run with --apply to consume.`)
    await mongoose.disconnect()
    return
  }

  let consumed = 0
  for (const j of missing) {
    await consumeInHouseMilling(ORG, String(j._id), SYS_UID)
    const has = await RawMaterialLedger.exists({ orgId: ORG, jobId: j._id, reason: 'consumption' })
    console.log(`  ${j.shortId ?? j._id}: ${has ? 'CONSUMED' : 'flagged (lot unavailable) — see stock_discrepancy'}`)
    if (has) consumed++
  }
  console.log(`\nApplied. ${consumed}/${missing.length} jobs now have a consumption row (rest flagged).`)
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
