import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import RawMaterial from './models/RawMaterial'
import StockAdjustment from './models/StockAdjustment'
import { computeStock } from './services/stock'

// READ-ONLY: why isn't mini-mogra milled flour visible/adjustable? Run against prod:
//   MONGODB_DB=mflow npx ts-node src/diag-mini-mogra.ts [variety]
const ORG = process.env.DIAG_ORG || 'millstory-bangalore'
const V = process.argv[2] || 'mini-mogra'

async function main() {
  await connectDB()
  console.log(`db="${mongoose.connection.name}" org="${ORG}" variety="${V}"\n`)

  const stock = await computeStock(ORG)
  const inStock = Object.prototype.hasOwnProperty.call(stock, V)
  console.log(`Appears as a row on the /stock page? ${inStock ? 'YES' : 'NO'}${inStock ? '  ' + JSON.stringify(stock[V]) : '  (no production/consumption/adjustment history)'}`)

  const cfg: any = await ProductConfig.findOne({ orgId: ORG, productKey: V }).lean()
  console.log(`\nProductConfig productKey="${V}"? ${cfg ? 'YES' : 'NO'}`)
  if (cfg) console.log('  ', { productType: cfg.productType, kgPerDrum: cfg.kgPerDrum, rawMaterialId: cfg.rawMaterialId ? String(cfg.rawMaterialId) : null, grainRecipe: (cfg.grainRecipe ?? []).map((g: any) => ({ raw: String(g.rawMaterialId), pct: g.percent ?? g.fraction })), needsReview: cfg.needsReview })

  const raws = await RawMaterial.find({ orgId: ORG, $or: [{ varietyKey: V }, { name: new RegExp('mogra', 'i') }] }).select('name category varietyKey').lean()
  console.log(`\nRaw materials matching varietyKey="${V}" or name~mogra:`, raws.map((r: any) => ({ name: r.name, category: r.category, varietyKey: r.varietyKey })))

  const jobs = await ProductionJob.find({ orgId: ORG, grainVariety: V }).select('shortId status millingOnly qty provisionedFor createdAt').lean()
  console.log(`\nProductionJobs with grainVariety="${V}": ${jobs.length}`)
  for (const j of jobs as any[]) console.log('  ', { shortId: j.shortId, status: j.status, millingOnly: j.millingOnly, qty: j.qty, provisionedFor: j.provisionedFor ? String(j.provisionedFor) : null })

  const adj = await StockAdjustment.find({ orgId: ORG, grainVariety: V }).lean()
  console.log(`\nStockAdjustments for "${V}": ${adj.length}`)

  const keys = Object.keys(stock).sort()
  console.log(`\nAll ${keys.length} varieties currently on the /stock page:`, keys.join(', '))
}

main().catch(e => console.error(e)).finally(() => mongoose.disconnect())
