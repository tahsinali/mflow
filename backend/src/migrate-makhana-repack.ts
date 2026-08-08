// One-off (idempotent) data migration — reclassify Makhana from `outsourced` to `repack`, and fix a
// mis-parsed Sharbati SKU. Scoped to millstory-bangalore. NO app-code change: `repack` is already the
// live packing-line mode (the spices/ghee run on it), so once Makhana is a repack job it gets the full
// batch-code → code → label → fill/seal/carton line and draws from a bulk RawMaterial (kg).
//
// Why: Makhana was modelled as `outsourced` (bought already-packed → carton-only graph, stock =
// white-label FinishedGoods units). But MillStory actually receives bulk makhana and packs it in house
// (code/label/fill), which is exactly the `repack` model. The carton-only graph left GN-29 unable to
// fill ("capped at 0"). See mflow_repack_null_variety_gating memory.
//
// What it does:
//   1. Makhana SKU mapping → productionMode 'repack' + grainVariety 'makhana'.
//   2. Create the Makhana RawMaterial (kg bucket) + ProductConfig (mirrors the Ghee wiring).
//   3. Convert the 550 on-hand white-label FG units → 55 kg bulk (retire the FG lots + ledger, inward
//      55 kg into the new RawMaterial via the real inwarding path). 550 units x 100 g = 55 kg.
//   4. GN-29 (the blocked pending job) → repack + grainVariety, then REBUILD its task graph via
//      createTasksForJob so it gets the repack packing line (was carton-only).
//   5. Delete the mis-parsed Sharbati mapping SKU252911252 (a duplicate Claude created in error;
//      Firstclub's real 1000 g Sharbati is the in-house SKU262279403), and repoint its pending job
//      SH-32 → SKU262279403 + in_house, rebuilding SH-32's graph as the in-house flour workflow.
//
// Historical makhana jobs (GN-7 dispatched, GN-15/GN-23 cancelled) are left as-built — a mapping change
// only affects future jobs, and rewriting a dispatched job's mode would corrupt its COGS/consumption
// history. Only the two live PENDING jobs (GN-29, SH-32) are rebuilt.
//
// Run against prod:  MONGODB_DB=mflow npx ts-node src/migrate-makhana-repack.ts
// Preview only:      MONGODB_DB=mflow DRY_RUN=1 npx ts-node src/migrate-makhana-repack.ts
import 'dotenv/config'
import mongoose from 'mongoose'
import ClientSkuMapping from './models/ClientSkuMapping'
import RawMaterial from './models/RawMaterial'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import RawMaterialLedger from './models/RawMaterialLedger'
import { createTasksForJob } from './services/taskEngine'
import { recordInwarding } from './services/rawInwarding'

const ORG = 'millstory-bangalore'
const BY = 'migrate-makhana-repack'
const DRY = process.env.DRY_RUN === '1'

const MAKHANA_SKU = 'SKU253824705'
const MAKHANA_VARIETY = 'makhana'
const BAD_SHARBATI_SKU = 'SKU252911252'   // mis-parsed duplicate to delete
const GOOD_SHARBATI_SKU = 'SKU262279403'  // Firstclub's real 1000 g in-house Sharbati

// Target jobs by EXACT _id, never shortId — short codes wrap 1..99 and are NOT unique (SH-32 alone
// matches multiple jobs). Each is asserted against its expected clientSku before any write, so a wrong
// id fails loud instead of mutating a healthy job.
const GN29_ID = '6a72cea34bb4c40570036ebd'  // makhana pending job (clientSku SKU253824705)
const SH32_ID = '6a72cea14bb4c40570036e8c'  // misclassified outsourced Sharbati (clientSku SKU252911252)

// Rebuild a pending job's task graph: drop its (wrong) tasks and recreate from the current
// productionMode/grainVariety via the real createTasksForJob path. Guarded — skips if the job already
// carries the target task (idempotent re-run).
async function rebuildGraph(jobId: mongoose.Types.ObjectId, expectTaskType: string, label: string) {
  const already = await Task.exists({ orgId: ORG, jobId, taskType: expectTaskType })
  if (already) { console.log(`  ${label}: already rebuilt (${expectTaskType} present) — skip`); return }
  if (DRY) { console.log(`  [dry] ${label}: would delete tasks + createTasksForJob`); return }
  const del = await Task.deleteMany({ orgId: ORG, jobId })
  await createTasksForJob(String(jobId), ORG, 'flour')
  const now = await Task.find({ orgId: ORG, jobId }).select('taskType').lean()
  console.log(`  ${label}: deleted ${del.deletedCount} old tasks, created ${now.length} (${now.map(t => t.taskType).join(', ')})`)
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {})
  console.log(`connected to db "${mongoose.connection.name}"${DRY ? ' (DRY RUN)' : ''}\n`)

  // ── 1. Makhana mapping → repack + variety ────────────────────────────────────────────────
  console.log('1. Makhana mapping → repack')
  if (!DRY) {
    const r = await ClientSkuMapping.updateOne(
      { orgId: ORG, clientSku: MAKHANA_SKU },
      { $set: { productionMode: 'repack', grainVariety: MAKHANA_VARIETY } },
    )
    console.log(`  mapping ${MAKHANA_SKU} → repack/${MAKHANA_VARIETY}: matched ${r.matchedCount}, modified ${r.modifiedCount}`)
  } else console.log(`  [dry] would set ${MAKHANA_SKU} → repack/${MAKHANA_VARIETY}`)

  // ── 2. Makhana RawMaterial + ProductConfig ───────────────────────────────────────────────
  console.log('\n2. Makhana RawMaterial + ProductConfig')
  let raw = await RawMaterial.findOne({ orgId: ORG, varietyKey: MAKHANA_VARIETY })
  if (!raw) {
    if (DRY) console.log(`  [dry] would create RawMaterial Makhana (varietyKey ${MAKHANA_VARIETY}, category other, kg)`)
    else {
      raw = await RawMaterial.create({ orgId: ORG, name: 'Makhana', varietyKey: MAKHANA_VARIETY, category: 'other', unit: 'kg', active: true, createdBy: BY })
      console.log(`  created RawMaterial Makhana (${raw._id})`)
    }
  } else console.log(`  RawMaterial ${MAKHANA_VARIETY} already exists (${raw._id})`)

  if (!DRY && raw) {
    const cfg = await ProductConfig.findOneAndUpdate(
      { orgId: ORG, productKey: MAKHANA_VARIETY },
      { $set: { rawMaterialId: raw._id, yieldPct: 1, updatedBy: BY } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    )
    console.log(`  ProductConfig ${MAKHANA_VARIETY} → rawMaterialId ${raw._id} (${cfg!._id})`)
  } else if (DRY) console.log(`  [dry] would upsert ProductConfig ${MAKHANA_VARIETY} → rawMaterialId`)

  // ── 3. Convert 550 white-label FG units → 55 kg bulk ─────────────────────────────────────
  console.log('\n3. Convert white-label FG → bulk kg')
  const fgLots = await FinishedGoodsLot.find({ orgId: ORG, source: 'white_label', clientSku: MAKHANA_SKU }).select('_id').lean()
  const fgIds = fgLots.map(l => l._id)
  if (fgIds.length) {
    if (DRY) console.log(`  [dry] would delete ${fgIds.length} white-label FG lot(s) + their ledger rows`)
    else {
      const dl = await FinishedGoodsLedger.deleteMany({ orgId: ORG, lotId: { $in: fgIds } })
      const dlot = await FinishedGoodsLot.deleteMany({ orgId: ORG, _id: { $in: fgIds } })
      console.log(`  retired ${dlot.deletedCount} FG lot(s), ${dl.deletedCount} ledger row(s)`)
    }
  } else console.log('  no white-label FG lots (already retired) — skip')

  // Inward 55 kg — guarded on current on-hand so a re-run doesn't double-stock.
  if (raw) {
    const deltas = await RawMaterialLedger.find({ orgId: ORG, rawMaterialId: raw._id }).select('delta').lean()
    const onHand = deltas.reduce((s, d) => s + (Number(d.delta) || 0), 0)
    if (onHand > 0) console.log(`  makhana raw on-hand already ${onHand} kg — skip inward`)
    else if (DRY) console.log('  [dry] would inward 55 kg into Makhana RawMaterial')
    else {
      const res = await recordInwarding({ orgId: ORG, createdBy: BY, rawMaterialId: String(raw._id), qtyReceived: 55, supplierBatchRef: 'white-label-FG→bulk conversion (550u × 100g)' })
      console.log(`  inwarded 55 kg (lot ${res.lotId}, ${res.status})`)
    }
  }

  // ── 4. GN-29 (makhana) → repack + rebuild graph ──────────────────────────────────────────
  console.log('\n4. GN-29 → repack + rebuild graph')
  const gn29 = await ProductionJob.findOne({ _id: GN29_ID, orgId: ORG })
  if (!gn29) console.warn(`  GN-29 (${GN29_ID}) not found — skip`)
  else if (gn29.get('clientSku') !== MAKHANA_SKU) {
    throw new Error(`ABORT: job ${GN29_ID} clientSku is ${gn29.get('clientSku')}, expected ${MAKHANA_SKU} (makhana) — wrong job, refusing to mutate`)
  } else {
    if (!DRY) await ProductionJob.updateOne({ _id: gn29._id }, { $set: { productionMode: 'repack', outsourced: false, grainVariety: MAKHANA_VARIETY } })
    console.log(`  GN-29 (${gn29._id}, ${gn29.get('shortId')}) → repack/${MAKHANA_VARIETY}`)
    await rebuildGraph(gn29._id, 'packer_code_all_pouches', 'GN-29')
  }

  // ── 5. Delete mis-parsed Sharbati mapping + repoint SH-32 → correct SKU / in_house ────────
  console.log('\n5. Delete bad Sharbati mapping + repoint SH-32')
  if (!DRY) {
    const d = await ClientSkuMapping.deleteOne({ orgId: ORG, clientSku: BAD_SHARBATI_SKU })
    console.log(`  deleted mapping ${BAD_SHARBATI_SKU}: ${d.deletedCount}`)
  } else console.log(`  [dry] would delete mapping ${BAD_SHARBATI_SKU}`)

  const sh32 = await ProductionJob.findOne({ _id: SH32_ID, orgId: ORG })
  if (!sh32) console.warn(`  SH-32 (${SH32_ID}) not found — skip`)
  else if (sh32.get('clientSku') !== BAD_SHARBATI_SKU) {
    throw new Error(`ABORT: job ${SH32_ID} clientSku is ${sh32.get('clientSku')}, expected ${BAD_SHARBATI_SKU} — wrong job, refusing to mutate`)
  } else {
    if (!DRY) await ProductionJob.updateOne({ _id: sh32._id }, { $set: { clientSku: GOOD_SHARBATI_SKU, productionMode: 'in_house', outsourced: false } })
    console.log(`  SH-32 (${sh32._id}, ${sh32.get('shortId')}) → clientSku ${GOOD_SHARBATI_SKU}, in_house`)
    await rebuildGraph(sh32._id, 'qm_grain_inspection', 'SH-32')
  }

  await mongoose.disconnect()
  console.log('\ndone')
}
main().catch(e => { console.error(e); process.exit(1) })
