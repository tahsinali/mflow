import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ConfigAuditLog from './models/ConfigAuditLog'
import { deriveShortName, ensureProductConfig } from './services/skuDetermination'

const ORG = 'millstory-bangalore'
const V = 'qa-autocreate-grain'   // synthetic key (no real variety uses it), cleaned up below

async function main() {
  await connectDB()

  // Pure: shortName derivation
  assert.equal(deriveShortName('ragi'), 'Ragi')
  assert.equal(deriveShortName('mp-wheat'), 'Mp Wheat')
  assert.equal(deriveShortName('foxtail-millet'), 'Foxtail Millet')

  // Clean slate
  await ProductConfig.deleteMany({ orgId: ORG, productKey: V })
  await ConfigAuditLog.deleteMany({ orgId: ORG, key: V })

  // No-ops: wrong mode / null variety
  assert.equal(await ensureProductConfig(ORG, V, 'outsourced', 'tester'), null)
  assert.equal(await ensureProductConfig(ORG, V, 'repack', 'tester'), null)
  assert.equal(await ensureProductConfig(ORG, null, 'in_house', 'tester'), null)
  assert.equal(await ProductConfig.countDocuments({ orgId: ORG, productKey: V }), 0)

  // Creates a stub for a new in_house variety
  const created = await ensureProductConfig(ORG, V, 'in_house', 'tester')
  assert.ok(created, 'expected a config to be created')
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: V })
  assert.ok(cfg)
  assert.equal(cfg!.get('kgPerDrum'), 70)
  assert.equal(cfg!.get('shortName'), 'Qa Autocreate Grain')
  assert.equal(cfg!.get('needsReview'), true)
  const audit = await ConfigAuditLog.findOne({ orgId: ORG, key: V, param: 'created' })
  assert.ok(audit, 'expected a created audit entry')

  // Idempotent: second call no-ops (config already exists)
  assert.equal(await ensureProductConfig(ORG, V, 'in_house', 'tester'), null)
  assert.equal(await ProductConfig.countDocuments({ orgId: ORG, productKey: V }), 1)

  // Cleanup
  await ProductConfig.deleteMany({ orgId: ORG, productKey: V })
  await ConfigAuditLog.deleteMany({ orgId: ORG, key: V })

  console.log('test-product-config-autocreate: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
