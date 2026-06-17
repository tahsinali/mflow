import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'
import { modeForDescription } from './config/productionModes'

dotenv.config()
const ORG = process.argv[2] || 'millstory-bangalore'

// Effective mode per the config: a rule match wins, else in_house (the default).
const eff = (text: string) => modeForDescription(text || '') ?? 'in_house'

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)

  // 1) Catalog mappings — re-classify by the config (uses productLabel as the text).
  const maps = await ClientSkuMapping.find({ orgId: ORG })
  let mUpdated = 0
  for (const m of maps) {
    const want = eff(m.get('productLabel') as string)
    if (m.get('productionMode') !== want) {
      console.log(`  catalog: ${m.get('clientSku')} "${m.get('productLabel')}"  ${m.get('productionMode')} -> ${want}`)
      m.set('productionMode', want)
      await m.save()
      mUpdated++
    }
  }

  // 2) Open PO drafts — re-classify each line (uses the original description).
  const drafts = await PoDraft.find({ orgId: ORG, status: 'review' })
  let lUpdated = 0
  for (const d of drafts) {
    const lines = d.get('lines') as any[]
    let changed = false
    for (const line of lines) {
      const want = eff(line.description || line.productLabel || '')
      if (line.productionMode !== want) {
        console.log(`  draft ${d.get('poNumber')}: ${line.clientSku}  ${line.productionMode} -> ${want}`)
        line.productionMode = want
        changed = true
        lUpdated++
      }
    }
    if (changed) { d.markModified('lines'); await d.save() }
  }

  console.log(`\nRefreshed ${mUpdated} catalog mappings + ${lUpdated} draft lines for ${ORG}.`)
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
