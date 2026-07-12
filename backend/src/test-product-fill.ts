import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob, makePoDraft } from './test/http'
import SubLot from './models/SubLot'
import { computeProductFill } from './services/productionProgressDb'

test('aggregates order lines of OPEN sales orders, incl. dispatched/completed lines', async () => {
  await connectDB()
  const orgId = 'pf-1'
  const j1 = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000, milledTotalKg: 60, packedTotalKg: 30 })
  // a DISPATCHED job — its SO is still open, so it must still count (reads ~fully packed)
  const j2 = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'dispatched', targetUnits: 50, packSizeGrams: 1000, milledTotalKg: 50, packedTotalKg: 50 })
  await makePoDraft(orgId, { status: 'created', lines: [
    { clientSku: 'R1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi Flour', jobId: j1._id },
    { clientSku: 'R2', qty: 50, packSizeGrams: 1000, productLabel: 'Ragi Flour', jobId: j2._id },
  ] })
  await SubLot.create({ orgId, jobId: j1._id, index: 1, quality: 'normal', kg: 40, qcPassed: false, createdBy: 'seed' })

  const rows = await computeProductFill(orgId)
  const ragi = rows.find(r => r.product === 'Ragi Flour')! // display = product label, grouped by variety
  assert.equal(ragi.targetKg, 150) // 100 + 50
  assert.equal(ragi.milledKg, 110) // 60 + 50 — dispatched job included
  assert.equal(ragi.sievedKg, 40)
  assert.equal(ragi.packedKg, 80)  // 30 + 50
  assert.equal(ragi.openSoCount, 1) // both lines live in ONE SO → 1 distinct SO, not 2 lines
})

test('openSoCount counts DISTINCT sales orders, not job lines', async () => {
  await connectDB()
  const orgId = 'pf-distinct'
  // same product spread across TWO open SOs, one of which has two lines
  const a1 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'dispatched', targetUnits: 400, packSizeGrams: 100 })
  const a2 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'completed', targetUnits: 325, packSizeGrams: 100 })
  const b1 = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'in_progress', targetUnits: 200, packSizeGrams: 100 })
  await makePoDraft(orgId, { status: 'created', lines: [
    { clientSku: 'K1', qty: 400, packSizeGrams: 100, productLabel: 'Kashmiri Chili', jobId: a1._id },
    { clientSku: 'K2', qty: 325, packSizeGrams: 100, productLabel: 'Kashmiri Chili', jobId: a2._id },
  ] }) // 2 lines, 1 SO
  await makePoDraft(orgId, { status: 'created', lines: [
    { clientSku: 'K3', qty: 200, packSizeGrams: 100, productLabel: 'Kashmiri Chili', jobId: b1._id },
  ] }) // 1 line, 1 SO
  const rows = await computeProductFill(orgId)
  const kc = rows.find(r => r.product === 'Kashmiri Chili')!
  assert.equal(kc.openSoCount, 2) // two SOs — not three job lines
})

test('makeup/child jobs (in createdJobIds but not a line) do NOT double-count the target', async () => {
  await connectDB()
  const orgId = 'pf-makeup'
  // reproduces PO-117424: a 40kg Kashmiri line, plus a 32.5kg makeup child re-producing part
  // of the same line. The child is in createdJobIds but is NOT its own order line.
  const parent = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'dispatched', targetUnits: 400, packSizeGrams: 100, packedTotalKg: 7.5 })
  const child = await makeJob(orgId, { grainVariety: 'kashmiri', product: 'Kashmiri Chili', status: 'completed', targetUnits: 325, packSizeGrams: 100, packedTotalKg: 10.6 })
  await makePoDraft(orgId, {
    status: 'created',
    createdJobIds: [parent._id, child._id],
    lines: [{ clientSku: 'K1', qty: 400, packSizeGrams: 100, productLabel: 'Kashmiri Chili', jobId: parent._id }],
  })
  const rows = await computeProductFill(orgId)
  const kc = rows.find(r => r.product === 'Kashmiri Chili')!
  assert.equal(kc.targetKg, 40)     // the LINE's demand only — child not added (was 72.5)
  assert.equal(kc.packedKg, 7.5)    // parent line's fill; child's 10.6 not counted
  assert.equal(kc.openSoCount, 1)
})

test('lines NOT in an open SO are excluded', async () => {
  await connectDB()
  const orgId = 'pf-closed'
  const orphan = await makeJob(orgId, { grainVariety: 'ragi', product: 'Ragi Flour', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000 })
  await makePoDraft(orgId, { status: 'completed', lines: [{ clientSku: 'R1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi Flour', jobId: orphan._id }] }) // closed SO
  const rows = await computeProductFill(orgId)
  assert.equal(rows.length, 0)
})

test('non-milled item (no grainVariety) shows by product name, not "unknown"', async () => {
  await connectDB()
  const orgId = 'pf-spice'
  const jh = await makeJob(orgId, { grainVariety: null, product: 'Haldi', status: 'in_progress', targetUnits: 20, packSizeGrams: 100 })
  await makePoDraft(orgId, { status: 'created', lines: [{ clientSku: 'H1', qty: 20, packSizeGrams: 100, productLabel: 'Haldi', jobId: jh._id }] })
  const rows = await computeProductFill(orgId)
  assert.ok(rows.find(r => r.product === 'Haldi'), 'Haldi shows by name')
  assert.equal(rows.find(r => r.product === 'unknown'), undefined)
})
