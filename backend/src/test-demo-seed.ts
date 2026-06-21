import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import SystemFlag from './models/SystemFlag'
import StockAdjustment from './models/StockAdjustment'
import ProductConfig from './models/ProductConfig'
import { seedDemoOrg, DEMO_ORG } from './demo/seedDemo'
import { seedDemoData } from './demo/seedDemo'
import { purgeDemo } from './demo/purgeDemo'

async function counts() {
  return {
    jobs: await ProductionJob.countDocuments({ orgId: DEMO_ORG }),
    pos: await PoDraft.countDocuments({ orgId: DEMO_ORG }),
    challans: await Challan.countDocuments({ orgId: DEMO_ORG }),
    flags: await SystemFlag.countDocuments({ orgId: DEMO_ORG }),
    // These accumulate across reseeds if purgeDemo misses them — the bug this guards against.
    adjustments: await StockAdjustment.countDocuments({ orgId: DEMO_ORG }),
    configs: await ProductConfig.countDocuments({ orgId: DEMO_ORG }),
  }
}

test('seedDemoData builds the narrative dataset, idempotently with purge', async () => {
  await connectDB()
  await seedDemoOrg()
  await seedDemoData()
  const first = await counts()
  assert.equal(first.jobs, 7, '5 snapshot + 2 live jobs')
  assert.equal(first.pos, 3, 'three PO drafts: ACME-001 + GLOBEX-001 created, ACME-002 in review')
  assert.equal(first.challans, 1, 'one dispatched challan')
  assert.equal(first.flags, 3, 'three system flags: rush-PO alert, mill-temp warning, QC info')
  assert.equal(first.adjustments, 4, 'one stock adjustment per variety')
  assert.equal(first.configs, 4, 'one intermediate-goods config per variety')

  await purgeDemo()
  await seedDemoOrg()
  await seedDemoData()
  const second = await counts()
  assert.deepEqual(second, first, 'purge + reseed yields identical counts')
})
