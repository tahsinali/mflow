import 'dotenv/config'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'

// Seed the org's product short-name catalog (~12 products). shortName drives the
// unit meta line + the Floor Feed; long product labels are kept off cards/feed.
// Later this is maintained via PO-ingestion / admin. kgPerDrum is only set on insert
// so existing per-product config (psdSpec, lotSizeDrums, etc.) is preserved.
const ORG = 'millstory-bangalore'

const CATALOG: Array<{ productKey: string; shortName: string }> = [
  { productKey: 'ragi', shortName: 'Ragi' },
  { productKey: 'sharbati', shortName: 'Sharbati' },
  { productKey: 'mp-wheat', shortName: 'MP Wheat' },
  { productKey: 'jowar', shortName: 'Jowar' },
  { productKey: 'bajra', shortName: 'Bajra' },
  { productKey: 'multigrain', shortName: 'Multigrain' },
  { productKey: 'khapli', shortName: 'Khapli' },
  { productKey: 'besan', shortName: 'Besan' },
  { productKey: 'maida', shortName: 'Maida' },
  { productKey: 'sooji', shortName: 'Sooji' },
  { productKey: 'wheat', shortName: 'Wheat' },
  { productKey: 'foxtail-millet', shortName: 'Foxtail' },
  { productKey: 'barnyard-millet', shortName: 'Barnyard' },
]

async function seed() {
  await connectDB()
  for (const p of CATALOG) {
    await ProductConfig.findOneAndUpdate(
      { orgId: ORG, productKey: p.productKey },
      { $set: { shortName: p.shortName }, $setOnInsert: { kgPerDrum: 70, updatedBy: 'seed-script' } },
      { upsert: true, new: true }
    )
  }
  console.log(`Seeded ${CATALOG.length} product short-names for ${ORG}`)
  process.exit(0)
}

seed()
