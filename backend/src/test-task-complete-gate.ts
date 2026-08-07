import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import User from './models/User'
import MillRun from './models/MillRun'
import { as, makeJob, makeTask } from './test/http'

// A gated fill task (in_progress, owned by the caller) for a SKU needing 1 pouch/unit, target 300,
// with `pouchStock` blank pouches on hand. No grainVariety → only the pouch input gates here.
// The caller holds the manual_fill skill so the (separate) skill gate passes and the MATERIAL gate
// is what's under test here.
async function seed(orgId: string, pouchStock: number) {
  const SKU = 'GATE-1KG'
  await User.create({ orgId, firebaseUid: 'packer-x', email: `packer-x-${orgId}@x.in`, displayName: 'PX', roles: ['packer'], skills: ['manual_fill'] as never })
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: '1kg pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  if (pouchStock > 0) await MaterialLedger.create({ orgId, materialId: pouch._id, delta: pouchStock, reason: 'stock_in', createdBy: 'qa' })
  const job = await makeJob(orgId, { clientSku: SKU, targetUnits: 300, packSizeGrams: 1000 })
  const task = await makeTask(orgId, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'in_progress', assignedTo: 'packer-x' })
  return { task }
}

test('POST /tasks/:id/complete HARD-blocks (409) a zero-capacity gated fill task', async () => {
  await connectDB()
  const orgId = 'gate-zero'
  const { task } = await seed(orgId, 0)
  const res = await as({ roles: ['packer'], orgId, uid: 'packer-x' }).post(`/api/tasks/${task._id}/complete`)
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_insufficient_material')
})

test('the material gate lets a sufficiently-stocked gated task through (not 409)', async () => {
  await connectDB()
  const orgId = 'gate-ok'
  const { task } = await seed(orgId, 500)
  const res = await as({ roles: ['packer'], orgId, uid: 'packer-x' }).post(`/api/tasks/${task._id}/complete`)
  assert.notEqual(res.status, 409)
})

test('the gate ignores non-packing task types (a miller task is never 409 by the MATERIAL gate)', async () => {
  await connectDB()
  const orgId = 'gate-miller'
  const job = await makeJob(orgId)
  const task = await makeTask(orgId, { jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-x' })
  // Give it recorded output so the (separate) zero-output gate passes — this test is about the MATERIAL gate.
  await MillRun.create({ orgId, jobId: job._id, equipmentId: job._id, millNumber: 1, createdBy: 'qa', status: 'running', hopperLoads: [{ kg: 500, at: new Date() }] })
  const res = await as({ roles: ['miller'], orgId, uid: 'miller-x' }).post(`/api/tasks/${task._id}/complete`)
  assert.notEqual(res.status, 409)
})
