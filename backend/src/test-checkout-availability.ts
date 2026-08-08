import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import StockAdjustment from './models/StockAdjustment'
import { evaluateTask } from './services/availability'

// Regression: the shared flour pool must NOT be "reserved" away from a job by OTHER in-progress jobs.
// Previously evaluateTask deflated a job's flour by `committedFlourKg` — the full still-owed flour of
// every other in-progress in-house job of the same variety. With several jobs at the pack stage that
// forward reservation exceeded the physical pool, so each job reserved the flour away from the others
// and NONE could complete (a soft deadlock) even though the flour physically existed. The per-tally
// gate already prevents real overdraw (every carton re-checks the live physical pool, and in-progress
// tallies debit it immediately), so capacity/blocked here must reflect PHYSICAL drawable flour only.
test('concurrent in-house jobs do not reserve the shared flour pool away from each other', async () => {
  await connectDB()
  const orgId = 'co-checkout'
  // 250 kg of drawable sharbati flour physically on hand.
  await StockAdjustment.create({ orgId, grainVariety: 'sharbati', deltaKg: 250, reason: 'found_stock', createdBy: 'qa' })

  // Job A: 300 units × 1kg, in-progress fill, nothing tallied → under the OLD model it "reserved" 300 kg.
  const a = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 300, unit: 'kg',
    status: 'in_progress', shortId: 'A', grainVariety: 'sharbati', targetUnits: 300, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await Task.create({ orgId, jobId: a._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })

  // Job B: 100 units × 1kg, also in-progress fill. Its own draw needs 100 kg — well within the 250 kg pool.
  const b = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId: 'B', grainVariety: 'sharbati', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await Task.create({ orgId, jobId: b._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })

  // Evaluating B: capacity reflects the PHYSICAL 250 kg pool (250 units), NOT 250 − A's 300 = negative.
  // Old (reservation) behaviour would return maxUnits 0 and block B despite the flour being right there.
  const evB = await evaluateTask(orgId, {
    _id: b._id, targetUnits: 100, grainVariety: 'sharbati', packSizeGrams: 1000, productionMode: 'in_house',
  }, 'packer_fill_pouches')
  assert.equal(evB.remaining, 100)
  assert.equal(evB.maxUnits, 250)                    // floor(250 kg / 1 kg-per-unit), not deflated by A
  assert.equal(evB.shortages.length, 0)              // 250 kg physically covers B's 100 owed

  // Symmetric for A: physical 250 kg → 250 units capacity; short only against A's own 300 owed, never
  // blocked to zero by B's reservation.
  const evA = await evaluateTask(orgId, {
    _id: a._id, targetUnits: 300, grainVariety: 'sharbati', packSizeGrams: 1000, productionMode: 'in_house',
  }, 'packer_fill_pouches')
  assert.equal(evA.maxUnits, 250)
})
