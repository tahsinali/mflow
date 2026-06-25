import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import SystemFlag from './models/SystemFlag'
import { runInventorySweep } from './services/inventorySweep'
import { as, anon, expectDenied } from './test/http'

async function openLowStock(orgId: string) {
  return SystemFlag.find({ orgId, type: 'low_stock', status: 'open', source: 'inventory_sweep' }).lean()
}

test('sweep raises one low_stock flag for a short packing material, deduped across runs', async () => {
  await connectDB()
  const orgId = 'sweep-pack'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: '1kg pouch', tracking: 'derived', amberThreshold: 100, redThreshold: 40, createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 50, reason: 'stock_in', createdBy: 'qa' }) // 50 ≤ amber 100

  const r1 = await runInventorySweep(orgId)
  assert.equal(r1.raised, 1)
  let flags = await openLowStock(orgId)
  assert.equal(flags.length, 1)
  assert.equal((flags[0].payload as any).refId, String(pouch._id))

  // Second run while still short → no duplicate.
  const r2 = await runInventorySweep(orgId)
  assert.equal(r2.raised, 0)
  flags = await openLowStock(orgId)
  assert.equal(flags.length, 1)
})

test('sweep auto-resolves the flag once restocked above threshold', async () => {
  await connectDB()
  const orgId = 'sweep-resolve'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'p', tracking: 'derived', amberThreshold: 100, redThreshold: 40, createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 50, reason: 'stock_in', createdBy: 'qa' })
  await runInventorySweep(orgId)
  assert.equal((await openLowStock(orgId)).length, 1)

  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 200, reason: 'stock_in', createdBy: 'qa' }) // now 250 > amber
  const r = await runInventorySweep(orgId)
  assert.equal(r.resolved, 1)
  assert.equal((await openLowStock(orgId)).length, 0)
})

test('POST /inventory/shortage-sweep is auth + manager gated', async () => {
  await connectDB()
  expectDenied(await anon().post('/api/inventory/shortage-sweep'))
  expectDenied(await as({ roles: ['packer'], orgId: 'sweep-route' }).post('/api/inventory/shortage-sweep'))
  const ok = await as({ roles: ['plant_manager'], orgId: 'sweep-route' }).post('/api/inventory/shortage-sweep')
  assert.equal(ok.status, 200)
  assert.ok('raised' in ok.body && 'resolved' in ok.body)
})
