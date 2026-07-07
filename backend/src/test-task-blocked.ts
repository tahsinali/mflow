import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import { syncBlockedTaskFlags } from './services/taskBlocked'

async function openBlocked(orgId: string) {
  return SystemFlag.find({ orgId, type: 'task_blocked', status: 'open', source: 'task_gate' }).lean()
}

// A ready fill task for a job whose SKU needs blank pouches, with `pouchStock` on hand.
async function seedFillTask(orgId: string, pouchStock: number) {
  const SKU = 'BLK-1KG'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: '1kg pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  if (pouchStock > 0) await MaterialLedger.create({ orgId, materialId: pouch._id, delta: pouchStock, reason: 'stock_in', createdBy: 'qa' })
  const job = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 300, clientSku: SKU, targetUnits: 300, packSizeGrams: 1000, deliveryDeadline: new Date(Date.now() + 864e5), createdBy: 'qa' })
  const task = await Task.create({ orgId, jobId: job._id, taskType: 'packer_fill_pouches', status: 'ready', sequence: 23, roleRequired: 'packer' })
  return { pouch, job, task }
}

test('syncBlockedTaskFlags raises a task_blocked flag when capacity is 0', async () => {
  await connectDB()
  const orgId = 'blk-zero'
  const { task } = await seedFillTask(orgId, 0)   // no pouches → maxUnits 0
  const r = await syncBlockedTaskFlags(orgId)
  assert.equal(r.raised, 1)
  const flags = await openBlocked(orgId)
  assert.equal(flags.length, 1)
  assert.equal((flags[0].payload as any).taskId, String(task._id))
})

test('no flag when capacity is sufficient', async () => {
  await connectDB()
  const orgId = 'blk-ok'
  await seedFillTask(orgId, 500)   // plenty
  const r = await syncBlockedTaskFlags(orgId)
  assert.equal(r.raised, 0)
  assert.equal((await openBlocked(orgId)).length, 0)
})

// An over-committed intermediate-flour pool: another job's in-progress fill has already committed
// (owed × packSize) far more flour than the variety's gross on-hand, so this job's checkout-aware
// onHand = gross − committed goes NEGATIVE, and maxUnits (floor(onHand/perUnit)) goes negative with
// it. The old `=== 0` check missed this (worse-than-zero) case; `<= 0` must still catch it.
// Sized so only ONE side of the pair goes negative: this job owes just 5 kg (≤ the 10 kg gross), so
// it doesn't itself push the other job's pool underwater; the other job owes 1000 kg (≫ gross), which
// pushes THIS job's pool to 10 − 1000 = −990.
test('syncBlockedTaskFlags raises a task_blocked flag when capacity is negative (over-committed pool)', async () => {
  await connectDB()
  const orgId = 'blk-negative'
  const variety = 'RAGI'
  await ProductConfig.create({ orgId, productKey: variety, kgPerDrum: 10, updatedBy: 'qa' })

  // This job: 10 kg gross on hand (1 drum), only 5 units (5 kg) still owed at 1 kg/unit.
  const job = await ProductionJob.create({
    orgId, product: 'P', productCategory: 'flour', qty: 5, targetUnits: 5, packSizeGrams: 1000,
    grainVariety: variety, deliveryDeadline: new Date(Date.now() + 864e5), createdBy: 'qa',
  })
  await SubLot.create({ orgId, jobId: job._id, index: 1, drumCount: 1, quality: 'normal', qcPassed: true, createdBy: 'qa' })
  const task = await Task.create({ orgId, jobId: job._id, taskType: 'packer_fill_pouches', status: 'in_progress', sequence: 23, roleRequired: 'packer' })

  // Another job, same variety, whose in-progress fill commits 1000 kg (1000 owed units × 1 kg) — far
  // more than the 10 kg gross — pushing this job's onHand to 10 − 1000 = −990 (maxUnits < 0), while
  // its own view of the pool (10 − 5 = 5) stays non-negative so it does NOT itself raise a flag.
  const otherJob = await ProductionJob.create({
    orgId, product: 'P', productCategory: 'flour', qty: 1000, targetUnits: 1000, packSizeGrams: 1000,
    grainVariety: variety, deliveryDeadline: new Date(Date.now() + 864e5), createdBy: 'qa',
  })
  await Task.create({ orgId, jobId: otherJob._id, taskType: 'packer_fill_pouches', status: 'in_progress', sequence: 23, roleRequired: 'packer' })

  const r = await syncBlockedTaskFlags(orgId)
  assert.equal(r.raised, 1)
  const flags = await openBlocked(orgId)
  assert.equal(flags.length, 1)
  assert.equal((flags[0].payload as any).taskId, String(task._id))
})

test('flag auto-resolves once material arrives', async () => {
  await connectDB()
  const orgId = 'blk-resolve'
  const { pouch } = await seedFillTask(orgId, 0)
  await syncBlockedTaskFlags(orgId)
  assert.equal((await openBlocked(orgId)).length, 1)

  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 500, reason: 'stock_in', createdBy: 'qa' })
  const r = await syncBlockedTaskFlags(orgId)
  assert.equal(r.resolved, 1)
  assert.equal((await openBlocked(orgId)).length, 0)
})
