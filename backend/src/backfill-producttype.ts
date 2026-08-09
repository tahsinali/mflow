// Backfill ProductConfig.productType for legacy configs created before the field existed.
// Such docs have NO stored productType, so {productType:'milled'} queries (Mill Plan dropdown,
// intermediate-goods stock) silently exclude them even though the config page shows them as
// "Milled" (Mongoose hydrates the schema default on read). Sets productType:'milled' ONLY where
// the field is absent AND the config is not a blend (no blendRecipe) — so it never mistypes a blend.
//
// PREVIEW (default, no writes):  cd backend && MONGODB_DB=mflow npx ts-node src/backfill-producttype.ts millstory-bangalore
// APPLY:                         cd backend && MONGODB_DB=mflow npx ts-node src/backfill-producttype.ts millstory-bangalore --apply
import mongoose from 'mongoose'
import 'dotenv/config'
import ProductConfig from './models/ProductConfig'

async function main() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId) { console.error('usage: backfill-producttype.ts <orgId> [--apply]'); process.exit(1) }
  await mongoose.connect(process.env.MONGODB_URI!, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {})
  console.log(`DB=${mongoose.connection.name}  org=${orgId}  mode=${apply ? 'APPLY' : 'PREVIEW'}\n`)

  // .lean() so we see the RAW stored doc (no hydration default masking the absent field)
  const missing = await ProductConfig.collection.find({ orgId, productType: { $exists: false } }).toArray()
  const toMilled = missing.filter((c: any) => !c.blendRecipe || Object.keys(c.blendRecipe || {}).length === 0)
  const blendish = missing.filter((c: any) => c.blendRecipe && Object.keys(c.blendRecipe || {}).length > 0)

  console.log(`configs with NO stored productType: ${missing.length}`)
  toMilled.forEach((c: any) => console.log(`  → milled: ${c.productKey}`))
  blendish.forEach((c: any) => console.log(`  ! SKIP (has blendRecipe — set manually): ${c.productKey}`))

  if (!apply) { console.log(`\nPREVIEW only. Re-run with --apply to set productType:'milled' on the ${toMilled.length} config(s) above.`); await mongoose.disconnect(); return }
  if (toMilled.length === 0) { console.log('\nNothing to backfill.'); await mongoose.disconnect(); return }
  const res = await ProductConfig.collection.updateMany(
    { orgId, productType: { $exists: false }, $or: [{ blendRecipe: { $exists: false } }, { blendRecipe: {} }] },
    { $set: { productType: 'milled' } },
  )
  console.log(`\nAPPLIED: ${res.modifiedCount} config(s) set to productType:'milled'.`)
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
