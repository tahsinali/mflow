import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob, makePoDraft } from './test/http'
import SubLot from './models/SubLot'
import { computeProductFill } from './services/productionProgressDb'

test('aggregates jobs of OPEN sales orders, incl. dispatched/completed lines', async () => {
  await connectDB()
  const orgId = 'pf-1'
  const j1 = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000, milledTotalKg: 60, packedTotalKg: 30 })
  // a DISPATCHED job — its SO is still open, so it must still count (reads ~fully packed)
  const j2 = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'dispatched', targetUnits: 50, packSizeGrams: 1000, milledTotalKg: 50, packedTotalKg: 50 })
  await makePoDraft(orgId, { status: 'created', createdJobIds: [j1._id, j2._id] })
  await SubLot.create({ orgId, jobId: j1._id, index: 1, quality: 'normal', kg: 40, qcPassed: false, createdBy: 'seed' })

  const rows = await computeProductFill(orgId)
  const ragi = rows.find(r => r.product === 'Ragi Flour')! // display = product label, grouped by variety
  assert.equal(ragi.targetKg, 150) // 100 + 50
  assert.equal(ragi.milledKg, 110) // 60 + 50 — dispatched job included
  assert.equal(ragi.sievedKg, 40)
  assert.equal(ragi.packedKg, 80)  // 30 + 50
  assert.equal(ragi.openSoCount, 1) // both jobs live in ONE SO → 1 distinct SO, not 2 lines
})

test('openSoCount counts DISTINCT sales orders, not job lines', async () => {
  await connectDB()
  const orgId = 'pf-distinct'
  // same product spread across TWO open SOs, one of which has two lines
  const a1 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'dispatched', targetUnits: 400, packSizeGrams: 100 })
  const a2 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'completed', targetUnits: 325, packSizeGrams: 100 })
  const b1 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'in_progress', targetUnits: 200, packSizeGrams: 100 })
  await makePoDraft(orgId, { status: 'created', createdJobIds: [a1._id, a2._id] }) // 2 lines, 1 SO
  await makePoDraft(orgId, { status: 'created', createdJobIds: [b1._id] })          // 1 line, 1 SO
  const rows = await computeProductFill(orgId)
  const kc = rows.find(r => r.product === 'Kashmiri Chili')!
  assert.equal(kc.openSoCount, 2) // two SOs — not three job lines
})

test('jobs NOT in an open SO are excluded', async () => {
  await connectDB()
  const orgId = 'pf-closed'
  const orphan = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000 })
  await makePoDraft(orgId, { status: 'completed', createdJobIds: [orphan._id] }) // closed SO
  const rows = await computeProductFill(orgId)
  assert.equal(rows.length, 0)
})

test('non-milled item (no grainVariety) shows by product name, not "unknown"', async () => {
  await connectDB()
  const orgId = 'pf-spice'
  const jh = await makeJob(orgId, { grainVariety: null, product: 'Haldi', status: 'in_progress', targetUnits: 20, packSizeGrams: 100 })
  await makePoDraft(orgId, { status: 'created', createdJobIds: [jh._id] })
  const rows = await computeProductFill(orgId)
  assert.ok(rows.find(r => r.product === 'Haldi'), 'Haldi shows by name')
  assert.equal(rows.find(r => r.product === 'unknown'), undefined)
})
