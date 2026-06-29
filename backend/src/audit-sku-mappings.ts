import 'dotenv/config'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import RawMaterial from './models/RawMaterial'
import MaterialBom from './models/MaterialBom'

async function main() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()
  const maps = await ClientSkuMapping.find({ orgId, status: { $in: ['pending', 'confirmed'] } }).lean() as any[]
  const rawKeys = new Set((await RawMaterial.find({ orgId }).select('varietyKey').lean() as any[]).map(r => r.varietyKey))
  const bomSkus = new Set((await MaterialBom.find({ orgId }).select('productSku').lean() as any[]).map(b => b.productSku))
  console.log(`\n${maps.length} SKU mappings in ${orgId}:\n`)
  for (const m of maps) {
    const mode = m.productionMode
    const needsBulk = mode === 'repack' || mode === 'in_house'   // we-pack modes need a bulk-material source
    const needsBom = mode !== 'outsourced'                       // we-pack modes need a packing BOM
    const bulkOk = !needsBulk || rawKeys.has(m.grainVariety)
    const bomOk = !needsBom || bomSkus.has(m.clientSku)
    const flags = [bulkOk ? '' : 'NO bulk-material link', bomOk ? '' : 'NO packing BOM'].filter(Boolean).join(' · ')
    console.log(`  ${m.clientSku}  [${mode}]  variety=${m.grainVariety ?? '—'}  ${flags || 'ok'}`)
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
