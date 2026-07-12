import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob, makePoDraft } from './test/http'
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
  assert.equal(c.bucket, 'future')
  assert.equal(c.lines.length, 1)
  assert.deepEqual(c.lines[0], { product: 'Sharbati Atta 1kg', targetKg: 200, milledKg: 150, sievedKg: 120, packedKg: 90 })
})

test('excludes SOs whose dispatch date is outside ±7 days', async () => {
  await connectDB()
  const orgId = 'ord-2'
  await makePoDraft(orgId, { status: 'created', poNumber: 'PO-FAR', clientName: 'Zepto', dispatchTargetDate: new Date('2026-07-25T06:00:00Z'), lines: [] })
  const cards = await computeOrders(orgId, now)
  assert.equal(cards.find(c => c.soCode.startsWith('ZE')), undefined)
})
