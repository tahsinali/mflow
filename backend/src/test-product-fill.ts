import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob } from './test/http'
import SubLot from './models/SubLot'
import { computeProductFill } from './services/productionProgressDb'

test('aggregates open jobs by grainVariety with sieved from SubLots', async () => {
  await connectDB()
  const orgId = 'pf-1'
  const j1 = await makeJob(orgId, { grainVariety: 'ragi', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000, milledTotalKg: 60, packedTotalKg: 30 })
  await makeJob(orgId, { grainVariety: 'ragi', status: 'pending', targetUnits: 50, packSizeGrams: 1000, milledTotalKg: 0, packedTotalKg: 0 })
  await SubLot.create({ orgId, jobId: j1._id, index: 1, quality: 'normal', kg: 40, qcPassed: false, createdBy: 'seed' })

  const rows = await computeProductFill(orgId)
  const ragi = rows.find(r => r.product === 'Ragi Flour')! // display = product label, grouped by variety
  assert.equal(ragi.targetKg, 150) // 100 + 50
  assert.equal(ragi.milledKg, 60)
  assert.equal(ragi.sievedKg, 40)
  assert.equal(ragi.packedKg, 30)
  assert.equal(ragi.openSoCount, 2)
})

test('non-milled item (no grainVariety) shows by product name, not "unknown"', async () => {
  await connectDB()
  const orgId = 'pf-spice'
  await makeJob(orgId, { grainVariety: null, product: 'Haldi', status: 'in_progress', targetUnits: 20, packSizeGrams: 100 })
  const rows = await computeProductFill(orgId)
  assert.ok(rows.find(r => r.product === 'Haldi'), 'Haldi shows by name')
  assert.equal(rows.find(r => r.product === 'unknown'), undefined)
})
