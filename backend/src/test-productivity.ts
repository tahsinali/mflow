import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob } from './test/http'
import PackTally from './models/PackTally'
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
