import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob, makePoDraft, makeChallan } from './test/http'
import SubLot from './models/SubLot'
import { computeOrders } from './services/productionProgressDb'

const now = new Date('2026-07-12T06:00:00Z')

test('builds an SO card with per-line fill for an in-window open PO', async () => {
  await connectDB()
  const orgId = 'ord-1'
  const job = await makeJob(orgId, { grainVariety: 'sharbati', targetUnits: 200, packSizeGrams: 1000, milledTotalKg: 150, packedTotalKg: 90, status: 'in_progress' })
  await SubLot.create({ orgId, jobId: job._id, index: 1, quality: 'normal', kg: 120, qcPassed: false, createdBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-9', clientName: 'Moksh',
    dispatchTargetDate: new Date('2026-07-14T06:00:00Z'),
    lines: [{ clientSku: 'S1', qty: 200, packSizeGrams: 1000, productLabel: 'Sharbati Atta', jobId: job._id }],
  })

  const cards = await computeOrders(orgId, now)
  assert.equal(cards.length, 1)
  const c = cards[0]
  assert.equal(c.soCode, 'MOG14')
  assert.equal(c.customer, 'Moksh')
  assert.deepEqual(c.poNumbers, ['PO-9'])
  assert.equal(c.bucket, 'future')
  assert.equal(c.lines.length, 1)
  assert.deepEqual(c.lines[0], { product: 'Sharbati Atta 1kg', targetKg: 200, milledKg: 150, sievedKg: 120, codedKg: 0, labeledKg: 0, packedKg: 90, shippedKg: 0, targetUnits: 200, codedUnits: 0, labeledUnits: 0 })
  assert.deepEqual(c.totals, { requiredUnits: 200, shippedUnits: 0, requiredKg: 200, shippedKg: 0 })
})

test('shipped kg reflects dispatched units from challans', async () => {
  await connectDB()
  const orgId = 'ord-ship'
  const job = await makeJob(orgId, { grainVariety: 'sharbati', targetUnits: 200, packSizeGrams: 1000, milledTotalKg: 200, packedTotalKg: 200, status: 'dispatched' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-S', clientName: 'Moksh', dispatchTargetDate: new Date('2026-07-13T06:00:00Z'),
    lines: [{ clientSku: 'S1', qty: 200, packSizeGrams: 1000, productLabel: 'Sharbati Atta', jobId: job._id }],
  })
  // 120 units dispatched → 120 kg shipped (× 1000g / 1000)
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: new Date('2026-07-13T03:00:00Z'), lines: [{ jobId: job._id, dispatchedUnits: 120 }] as any })
  const cards = await computeOrders(orgId, now)
  assert.equal(cards[0].lines[0].packedKg, 200)
  assert.equal(cards[0].lines[0].shippedKg, 120)
  // header roll-up: 120 of 200 units shipped, 120 of 200 kg
  assert.deepEqual(cards[0].totals, { requiredUnits: 200, shippedUnits: 120, requiredKg: 200, shippedKg: 120 })
})

test('aggregated SO lists source PO numbers, not the concatenated label', async () => {
  await connectDB()
  const orgId = 'ord-agg'
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'A + B', clientName: 'Moksh', dispatchTargetDate: new Date('2026-07-13T06:00:00Z'),
    sourcePos: [{ poNumber: 'A', clientGstin: 'G1', lines: [] }, { poNumber: 'B', clientGstin: 'G1', lines: [] }],
    lines: [],
  })
  const c = (await computeOrders(orgId, now)).find(x => x.customer === 'Moksh')!
  assert.deepEqual(c.poNumbers, ['A', 'B']) // not ['A + B', 'A', 'B']
})

test('two SOs for one customer on the same dispatch date stay distinct', async () => {
  await connectDB()
  const orgId = 'ord-dup'
  // Same customer, same dispatch date → identical soCode. The cards must still be separable by id
  // and carry their OWN quantities; keying the carousel on soCode made the second SO unreachable.
  const a = await makePoDraft(orgId, {
    status: 'created', poNumber: 'DUP-A', clientName: 'Moksh', dispatchTargetDate: new Date('2026-07-14T06:00:00Z'),
    lines: [{ clientSku: 'S1', qty: 363, packSizeGrams: 1000, productLabel: 'Sharbati Atta' }],
  })
  const b = await makePoDraft(orgId, {
    status: 'created', poNumber: 'DUP-B', clientName: 'Moksh', dispatchTargetDate: new Date('2026-07-14T06:00:00Z'),
    lines: [{ clientSku: 'S1', qty: 270, packSizeGrams: 1000, productLabel: 'Sharbati Atta' }],
  })
  const cards = await computeOrders(orgId, now)
  assert.equal(cards.length, 2, 'both SOs render as their own card')
  assert.equal(cards[0].soCode, cards[1].soCode, 'soCode collides — that is expected')
  assert.equal(new Set(cards.map(c => c.id)).size, 2, 'ids are unique')
  const cardA = cards.find(c => c.id === String(a._id))!
  const cardB = cards.find(c => c.id === String(b._id))!
  assert.equal(cardA.totals.requiredUnits, 363)
  assert.equal(cardB.totals.requiredUnits, 270)
})

test('excludes SOs whose dispatch date is outside ±7 days', async () => {
  await connectDB()
  const orgId = 'ord-2'
  await makePoDraft(orgId, { status: 'created', poNumber: 'PO-FAR', clientName: 'Zepto', dispatchTargetDate: new Date('2026-07-25T06:00:00Z'), lines: [] })
  const cards = await computeOrders(orgId, now)
  assert.equal(cards.find(c => c.soCode.startsWith('ZE')), undefined)
})

test('includes CLOSED (completed/expired) SOs within the past-7-day window', async () => {
  await connectDB()
  const orgId = 'ord-closed'
  // completed 3 days ago (in the past window) — should still appear on the carousel's past side
  await makePoDraft(orgId, { status: 'completed', poNumber: 'PO-DONE', clientName: 'Moksh', dispatchTargetDate: new Date('2026-07-09T06:00:00Z'), lines: [] })
  // expired 2 days ago — also included
  await makePoDraft(orgId, { status: 'expired', poNumber: 'PO-EXP', clientName: 'Zepto', dispatchTargetDate: new Date('2026-07-10T06:00:00Z'), lines: [] })
  // discarded is NOT shown
  await makePoDraft(orgId, { status: 'discarded', poNumber: 'PO-DISC', clientName: 'Blinkit', dispatchTargetDate: new Date('2026-07-10T06:00:00Z'), lines: [] })
  const cards = await computeOrders(orgId, now)
  assert.ok(cards.find(c => c.customer === 'Moksh' && c.bucket === 'past'), 'completed past SO shown')
  assert.ok(cards.find(c => c.customer === 'Zepto'), 'expired past SO shown')
  assert.equal(cards.find(c => c.customer === 'Blinkit'), undefined, 'discarded SO hidden')
})
