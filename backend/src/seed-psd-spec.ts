import 'dotenv/config'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import { PSD_DEFAULT_SPEC } from './constants/psd'

async function run() {
  await connectDB()
  const configs = await ProductConfig.find({})
  let updated = 0
  for (const c of configs) {
    if (!c.get('psdSpec')) {
      c.set('psdSpec', JSON.parse(JSON.stringify(PSD_DEFAULT_SPEC)))
      c.markModified('psdSpec')
      await c.save()
      updated++
      console.log(`seeded psdSpec for ${c.get('productKey')}`)
    }
  }
  console.log(`Done. Updated ${updated} of ${configs.length} configs.`)
  process.exit(0)
}
run().catch(e => { console.error(e); process.exit(1) })
