// READ-ONLY pre/post-deploy readiness check for plan-driven milling.
// For each milled ProductConfig in the target org, confirms the new siever
// production flow can resolve a single grain material + at least one open grain lot.
// Run against PROD:  cd backend && MONGODB_DB=mflow npx ts-node src/check-grain-resolution.ts millstory-bangalore
// (defaults to mflow_dev + no org filter if args omitted)
import mongoose from 'mongoose'
import 'dotenv/config'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import { resolveRawMaterialId } from './services/rawIdentity'

async function main() {
  const orgId = process.argv[2]
  const uri = process.env.MONGODB_URI!
  const dbName = process.env.MONGODB_DB || undefined
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`DB=${mongoose.connection.name}  org=${orgId ?? '(all)'}\n`)

  const q: any = { productType: 'milled' }
  if (orgId) q.orgId = orgId
  const configs = await ProductConfig.find(q).lean()
  console.log(`milled ProductConfigs: ${configs.length}\n`)

  let ok = 0, noRaw = 0, noLots = 0, multiGrain = 0
  for (const c of configs as any[]) {
    const label = `${c.orgId}/${c.productKey}`
    if (c.milledRecipe && Object.keys(c.milledRecipe || {}).length > 1) {
      multiGrain++; console.log(`  ~ ${label}: MULTI-GRAIN (milledRecipe) — not producible via single-grain run flow`); continue
    }
    let rawId: any = null
    try { rawId = await resolveRawMaterialId(c.orgId, c.productKey) } catch { rawId = null }
    if (!rawId) { noRaw++; console.log(`  ✗ ${label}: NO rawMaterialId resolved — siever grain picker will be EMPTY (set ProductConfig.rawMaterialId)`); continue }
    const rm = await RawMaterial.findById(rawId).lean() as any
    const openLots = await GrainLot.countDocuments({ orgId: c.orgId, rawMaterialId: rawId, status: 'open' })
    if (openLots === 0) { noLots++; console.log(`  ⚠ ${label}: resolves to grain '${rm?.varietyKey}' but 0 OPEN grain lots (picker empty until grain inwarded)`); continue }
    ok++; console.log(`  ✓ ${label}: grain '${rm?.varietyKey}' (${openLots} open lot(s))`)
  }
  console.log(`\nSummary: ${ok} ready · ${noRaw} unconfigured (rawMaterialId missing) · ${noLots} no-open-lots · ${multiGrain} multi-grain`)
  if (noRaw > 0) console.log(`ACTION: set ProductConfig.rawMaterialId on the ${noRaw} unconfigured milled product(s) before sievers use the new flow.`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
