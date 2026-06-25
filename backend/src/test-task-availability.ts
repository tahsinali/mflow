import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { as, anon, expectDenied, makeJob, makeTask } from './test/http'

async function seedGatedTask(orgId: string, pouchStock: number) {
  const SKU = 'AV-1KG'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'p', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  if (pouchStock > 0) await MaterialLedger.create({ orgId, materialId: pouch._id, delta: pouchStock, reason: 'stock_in', createdBy: 'qa' })
  const job = await makeJob(orgId, { clientSku: SKU, targetUnits: 300, packSizeGrams: 1000 })
  return makeTask(orgId, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'ready' })
}

test('GET /tasks/availability returns blocked=true for a zero-capacity gated task', async () => {
  await connectDB()
  const orgId = 'av-block'
  const t = await seedGatedTask(orgId, 0)
  const res = await as({ roles: ['packer'], orgId, uid: 'p' }).get(`/api/tasks/availability?taskIds=${t._id}`)
  assert.equal(res.status, 200)
  const a = res.body[String(t._id)]
  assert.ok(a, 'entry present')
  assert.equal(a.maxUnits, 0)
  assert.equal(a.blocked, true)
})

test('GET /tasks/availability returns blocked=false when stocked', async () => {
  await connectDB()
  const orgId = 'av-ok'
  const t = await seedGatedTask(orgId, 500)
  const res = await as({ roles: ['packer'], orgId, uid: 'p' }).get(`/api/tasks/availability?taskIds=${t._id}`)
  assert.equal(res.body[String(t._id)].blocked, false)
  assert.equal(res.body[String(t._id)].maxUnits, 500)   // capacity from 500 pouches (not capped at target)
})

test('code-pouches task on a SKU with no BOM is unconstrained, not blocked', async () => {
  await connectDB()
  const orgId = 'av-nobom'
  // No PackingMaterial / MaterialBom for this SKU at all — nothing to gate on.
  const job = await makeJob(orgId, { clientSku: 'NO-BOM-SKU', targetUnits: 300, packSizeGrams: 1000 })
  const t = await makeTask(orgId, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'ready' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' }).get(`/api/tasks/availability?taskIds=${t._id}`)
  assert.equal(res.status, 200)
  const a = res.body[String(t._id)]
  assert.ok(a, 'entry present')
  assert.equal(a.blocked, false)
  assert.equal(a.maxUnits, 300)        // unconstrained → full remainder
  assert.deepEqual(a.shortages, [])
})

test('GET /tasks/availability requires auth', async () => {
  await connectDB()
  expectDenied(await anon().get('/api/tasks/availability?taskIds=x'))
})
