import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import ClientSkuMapping from './models/ClientSkuMapping'

// Spice products are SOLD (they have client SKUs) but have no ProductConfig, so nothing in MFlow knows
// how they are produced — which is why they appear in no product picker, including lab-report coverage.
//
// Nothing here is invented: the product list is derived from ClientSkuMapping (what we actually sell),
// and each row is mapped 1:1 to the RawMaterial that shares its varietyKey. All five SKUs are
// productionMode 'repack' — bought as powder, repacked — so:
//   rawMaterialId  the powder drawn at packing (the repack/outsourced 1:1 mapping)
//   yieldPct 1     no milling loss; a repack neither gains nor loses mass
//   psdSpec null   particle-size distribution is a flour measurement, meaningless for bought powder
//
// Rows land needsReview:true. The mapping is inferred from data rather than confirmed by a human, and
// ProductConfig drives real production behaviour — an admin should open each and save it.
//
// Idempotent: existing rows are never overwritten. Run with MONGODB_DB=mflow_dev first.

const ORG = process.env.SEED_ORG_ID || 'millstory-bangalore'

function guard() {
  if (process.env.NODE_ENV === 'production') throw new Error('refusing to run in production')
  const db = process.env.MONGODB_DB
  if (!db) throw new Error('MONGODB_DB not set — refusing to run against the URI default')
  if (db === 'mflow' && process.env.ALLOW_PROD_SEED !== 'yes') {
    throw new Error('MONGODB_DB is the PRODUCTION database. Re-run with ALLOW_PROD_SEED=yes if that is intended.')
  }
}

async function main() {
  guard()
  await connectDB()
  console.log(`\n→ database "${mongoose.connection.name}"  org "${ORG}"\n`)

  // What do we sell that has no product config?
  //
  // VARIETIES overrides the derivation. It exists because dev and prod hold DIFFERENT ClientSkuMapping
  // data — the spice SKUs are only in prod — so the creation path can't be exercised in dev by
  // derivation alone. Run with the override in dev to test creation; run WITHOUT it in prod so the
  // list comes from real sales data rather than anything typed by hand.
  const override = String(process.env.VARIETIES ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const configured = new Set((await ProductConfig.find({ orgId: ORG }).select('productKey').lean() as any[])
    .map(c => c.productKey))
  let inScope: string[]
  if (override.length) {
    console.log(`  (using VARIETIES override: ${override.join(', ')})`)
    inScope = override
  } else {
    inScope = [...new Set((await ClientSkuMapping.find({ orgId: ORG }).lean() as any[])
      .map(s => String(s.grainVariety ?? '').trim()).filter(Boolean))]
  }
  const missing = inScope.filter(v => !configured.has(v))

  // Already-configured repack products can still be configured WRONG. Garam masala is the live case:
  // its SKU is repack, but its config carries yieldPct 0.92 (an 8% milling loss on something never
  // milled — it over-draws raw material) and a psdSpec (a flour mesh measurement offered for bought
  // powder). Correct those to the repack shape rather than leaving them silently wrong.
  const alreadyConfigured = inScope.filter(v => configured.has(v))
  let corrected = 0
  for (const key of alreadyConfigured) {
    const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: key }).lean() as any
    if (!cfg) continue
    const skus = await ClientSkuMapping.find({ orgId: ORG, grainVariety: key }).select('productionMode').lean() as any[]
    const modes = [...new Set(skus.map(s => s.productionMode))]
    // Same inference rule as the create path: under the VARIETIES override the SKUs may be absent
    // locally (dev), so an empty mode list is accepted there; without the override only real sales
    // data marks something a repack.
    const isRepack = (modes.length === 1 && modes[0] === 'repack') || (modes.length === 0 && override.length > 0)
    if (!isRepack) continue
    const needsFix = cfg.yieldPct !== 1 || !!cfg.psdSpec
    if (!needsFix) continue
    await ProductConfig.updateOne({ _id: cfg._id }, {
      $set: { yieldPct: 1, psdSpec: null, needsReview: true, updatedBy: 'seed-spice-product-configs' },
    })
    console.log(`  CORRECTED ${key} — yieldPct ${cfg.yieldPct} -> 1, psdSpec ${cfg.psdSpec ? 'cleared' : 'none'}`)
    corrected++
  }
  const mats = await RawMaterial.find({ orgId: ORG, varietyKey: { $in: missing } })
    .select('name varietyKey category').lean() as any[]
  const matByVariety = new Map(mats.map(m => [m.varietyKey, m]))

  let created = 0, skipped = 0
  for (const key of missing) {
    const mat = matByVariety.get(key)
    if (!mat) {
      // No material to draw from: creating a config would produce a product that can't be made.
      console.log(`  SKIP ${key} — no RawMaterial with varietyKey "${key}"`)
      skipped++
      continue
    }
    const skus = await ClientSkuMapping.find({ orgId: ORG, grainVariety: key }).select('productionMode').lean() as any[]
    const modes = [...new Set(skus.map(s => s.productionMode))]
    // Only the repack shape is safe to infer — anything milled needs a real recipe and yield. Under the
    // VARIETIES override the SKUs may not exist locally (dev), so an empty mode list is accepted there
    // and treated as repack; without the override a missing/!=repack mode is a hard skip.
    const inferredRepack = modes.length === 0 && override.length > 0
    if (!inferredRepack && (modes.length !== 1 || modes[0] !== 'repack')) {
      console.log(`  SKIP ${key} — productionMode ${modes.join('/') || 'unknown'}, not a plain repack`)
      skipped++
      continue
    }
    await ProductConfig.create({
      orgId: ORG,
      productKey: key,
      rawMaterialId: mat._id,
      yieldPct: 1,
      psdSpec: null,
      productType: 'milled',       // schema enum has no 'repack'; the rawMaterialId mapping is what marks it
      needsReview: true,
      minStockKg: 0,
      updatedBy: 'seed-spice-product-configs',   // provenance: these rows were not typed by a human
    })
    console.log(`  CREATED ${key} -> ${mat.name} (${mat.category})`)
    created++
  }

  // ── milled intermediates ────────────────────────────────────────────────────────────────────────
  // Varieties that are MILLED and consumed by blend recipes rather than sold — they have production
  // jobs but no client SKU, so the sales-derived list above never sees them.
  //
  // They already mill correctly without a config: resolveMapping() falls back to {kind:'single'} for
  // unconfigured in_house products and deducts the lots declared at grain inspection. Adding
  // rawMaterialId does NOT change what is deducted — 'direct' debits identically and merely flags when
  // a declared lot isn't the configured material (rawConsumption.ts:177). So this is a safety net.
  //
  // Unlike the repacks, yieldPct and psdSpec are left at their schema defaults: milling does lose mass
  // and particle size IS meaningful for a flour, and inventing either number would be worse than the
  // default. Configuring them also makes these products selectable in the Quality Specs editor, which
  // reads its subject list from ProductConfig — without a row there is no way to set limits on them.
  const milled = String(process.env.MILLED_VARIETIES ?? '').split(',').map(s => s.trim()).filter(Boolean)
  let milledCreated = 0
  for (const key of milled) {
    if (configured.has(key)) { console.log(`  ok      ${key} (already configured)`); continue }
    const mat = await RawMaterial.findOne({ orgId: ORG, varietyKey: key }).select('name category').lean() as any
    if (!mat) { console.log(`  SKIP ${key} — no RawMaterial with varietyKey "${key}"`); skipped++; continue }
    await ProductConfig.create({
      orgId: ORG,
      productKey: key,
      rawMaterialId: mat._id,
      productType: 'milled',
      needsReview: true,
      minStockKg: 0,
      updatedBy: 'seed-spice-product-configs',
    })
    console.log(`  CREATED (milled) ${key} -> ${mat.name} (${mat.category}) — default yield/PSD`)
    milledCreated++
  }

  console.log(`\ncreated ${created} repack, ${milledCreated} milled, corrected ${corrected}, skipped ${skipped}. Touched rows are marked "needs review" — open each in Product Config and save it.\n`)
  await done()
}

async function done() { await mongoose.disconnect(); process.exit(0) }
main().catch(e => { console.error('\nSEED FAILED:', e.message, '\n'); process.exit(1) })
