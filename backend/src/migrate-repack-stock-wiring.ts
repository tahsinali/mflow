// One-off (idempotent) data migration — wire the `grainVariety: null` repack/outsourced products to a
// stock material so the packer's carton/fill step is gated on received stock (and consumption actually
// decrements it). Both the availability gate AND consumeDeclaredForRun key off
// grainVariety → ProductConfig.rawMaterialId; a null grainVariety disables both (see
// availability.drawableFlourKg + skuDetermination.ts note). Scoped to millstory-bangalore.
//
//   1. 6 Zomato-channel spice SKUs → their EXISTING shared variety (same physical bulk stock).
//   2. Ghee (repack-from-bulk) → NEW received-stock RawMaterial + ProductConfig, wired.
//
// NOT makhana: makhana is `outsourced` (bought already packed), so its stock is received white-label
// FINISHED GOODS (units, keyed by clientSku), not a raw material — its Box & Carton step is gated by
// the whiteLabelFgOnHand path in availability.ts / packTally.ts, no variety wiring needed.
//
// Only affects FUTURE jobs (the mapping's grainVariety flows into jobs at creation). Reversible.
// Run against prod:  MONGODB_DB=mflow npx ts-node src/migrate-repack-stock-wiring.ts
// Preview only:      MONGODB_DB=mflow DRY_RUN=1 npx ts-node src/migrate-repack-stock-wiring.ts
import 'dotenv/config'
import mongoose from 'mongoose'
import RawMaterial from './models/RawMaterial'
import ProductConfig from './models/ProductConfig'
import ClientSkuMapping from './models/ClientSkuMapping'

const ORG = 'millstory-bangalore'
const BY = 'migrate-repack-stock-wiring'
const DRY = process.env.DRY_RUN === '1'

// Zomato spice SKU → existing variety (each already has a ProductConfig + raw material with real stock).
const ZOMATO_SPICES: { clientSku: string; grainVariety: string }[] = [
  { clientSku: '10322830', grainVariety: 'turmeric' },
  { clientSku: '10322831', grainVariety: 'kashmiri-chilli' },
  { clientSku: '10322832', grainVariety: 'cumin' },
  { clientSku: '10322833', grainVariety: 'Garam masala' },
  { clientSku: '10322834', grainVariety: 'guntur-chilli' },
  { clientSku: '10323388', grainVariety: 'coriander' },
]

// New received-stock products (no material today). Stock is a kg bucket; the per-unit draw comes from
// each job's packSizeGrams, so no fixed pack size lives on the material.
const NEW_PRODUCTS: { productKey: string; name: string; varietyKey: string; clientSku: string }[] = [
  { productKey: 'ghee', name: 'Ghee', varietyKey: 'ghee', clientSku: 'Ghee' },
]

async function wireMapping(clientSku: string, grainVariety: string) {
  if (DRY) {
    const n = await ClientSkuMapping.countDocuments({ orgId: ORG, clientSku })
    console.log(`  [dry] mapping ${clientSku} → ${grainVariety} (would touch ${n})`)
    return
  }
  const r = await ClientSkuMapping.updateMany({ orgId: ORG, clientSku }, { $set: { grainVariety } })
  console.log(`  mapping ${clientSku} → ${grainVariety}: matched ${r.matchedCount}, modified ${r.modifiedCount}`)
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {})
  console.log(`connected to db "${mongoose.connection.name}"${DRY ? ' (DRY RUN)' : ''}`)

  console.log('\n1. Zomato spices → shared existing variety')
  for (const s of ZOMATO_SPICES) {
    const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: s.grainVariety }).select('rawMaterialId').lean() as any
    if (!cfg?.rawMaterialId) { console.warn(`  SKIP ${s.clientSku}: no ProductConfig/rawMaterialId for "${s.grainVariety}"`); continue }
    await wireMapping(s.clientSku, s.grainVariety)
  }

  console.log('\n2. Makhana + Ghee → new received-stock material + config')
  for (const p of NEW_PRODUCTS) {
    let raw = await RawMaterial.findOne({ orgId: ORG, varietyKey: p.varietyKey })
    if (!raw) {
      if (DRY) console.log(`  [dry] would create RawMaterial ${p.name} (varietyKey ${p.varietyKey}, category other)`)
      else {
        raw = await RawMaterial.create({ orgId: ORG, name: p.name, varietyKey: p.varietyKey, category: 'other', unit: 'kg', active: true, createdBy: BY })
        console.log(`  created RawMaterial ${p.name} (${raw._id})`)
      }
    } else console.log(`  RawMaterial ${p.varietyKey} already exists (${raw._id})`)

    if (!DRY) {
      const rawId = raw!._id
      const cfg = await ProductConfig.findOneAndUpdate(
        { orgId: ORG, productKey: p.productKey },
        { $set: { rawMaterialId: rawId, yieldPct: 1, updatedBy: BY } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )
      console.log(`  ProductConfig ${p.productKey} → rawMaterialId ${rawId} (${cfg!._id})`)
    } else console.log(`  [dry] would upsert ProductConfig ${p.productKey} → rawMaterialId`)

    await wireMapping(p.clientSku, p.productKey)
  }

  await mongoose.disconnect()
  console.log('\ndone')
}
main().catch(e => { console.error(e); process.exit(1) })
