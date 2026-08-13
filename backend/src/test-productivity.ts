import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makeJob } from './test/http'
import PackTally from './models/PackTally'
import MillRun from './models/MillRun'
import SubLot from './models/SubLot'
import { computeProductivity } from './services/productivityDb'

test('productivity = actual logged units ÷ hours, attributed per worker, no task completion needed', async () => {
  await connectDB()
  const orgId = 'prod-1'
  const job = await makeJob(orgId, { clientSku: 'SKU-P' })
  // Two coding entries logged (task NOT completed) — 60 by Asha, 40 by Ravi.
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches', count: 60, loggedByName: 'Asha', addedBy: 'u1' })
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches', count: 40, loggedByName: 'Ravi', addedBy: 'u2' })

  // 2-hour window straddling now (entries just created fall inside).
  const from = new Date(Date.now() - 3_600_000)
  const to = new Date(Date.now() + 3_600_000)
  const report = await computeProductivity(orgId, from, to)

  assert.equal(report.hours, 2)
  const coded = report.stages.find(s => s.stage === 'batch_coded')!
  assert.equal(coded.actual, 100)     // actual logged, not any target
  assert.equal(coded.perHour, 50)     // 100 units / 2 h
  assert.equal(coded.workers.length, 2)
  assert.equal(coded.workers[0].name, 'Asha') // sorted by actual desc
  assert.equal(coded.workers[0].actual, 60)
  assert.equal(coded.workers[0].perHour, 30)  // 60 / 2 h
})

test('milled stage sums legacy hopper loads AND plan-driven grain-in, excluding reversed lots', async () => {
  await connectDB()
  const orgId = 'prod-milled'
  const at = new Date()
  // legacy task-card milling: 200 kg via a hopper load
  await MillRun.create({
    orgId, jobId: new mongoose.Types.ObjectId(), equipmentId: new mongoose.Types.ObjectId(),
    millNumber: 1, createdBy: 'u', status: 'running', hopperLoads: [{ kg: 200, at }],
  })
  // plan-driven run: 250 kg grain in → 180 kg flour out (job-less SubLot, no MillRun)
  await SubLot.create({ orgId, index: 0, quality: 'normal', createdBy: 'u', grainUsedKg: 250, kg: 180 })
  // a superseded correction: its 100 kg grain / 70 kg flour must be excluded
  const reversed = await SubLot.create({ orgId, index: 1, quality: 'normal', createdBy: 'u', grainUsedKg: 100, kg: 70 })
  await SubLot.collection.updateOne({ _id: reversed._id }, { $set: { reversedAt: at } })

  const from = new Date(Date.now() - 3_600_000)
  const to = new Date(Date.now() + 3_600_000)
  const report = await computeProductivity(orgId, from, to)
  const milled = report.stages.find(s => s.stage === 'milled')!
  assert.equal(milled.actual, 200 + 250) // hopper load + plan-driven grain; reversed 100 excluded
  const sieved = report.stages.find(s => s.stage === 'sieved')!
  assert.equal(sieved.actual, 180)       // plan-driven flour; reversed 70 excluded
})
