import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import mongoose from 'mongoose'
import { makePoDraft, makeChallan } from './test/http'
import { computeOutcome7d } from './services/deliveryOutcomeDb'

const now = new Date('2026-07-12T06:00:00Z')

test('a line fully shipped by its due date counts on-time', async () => {
  await connectDB()
  const orgId = 'oc-1'
  const jobId = new mongoose.Types.ObjectId()
  const due = new Date('2026-07-10T06:00:00Z') // 2 days ago, in the 7d window
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-1', clientName: 'Moksh', dispatchTargetDate: due,
    lines: [{ clientSku: 'S1', qty: 100, packSizeGrams: 1000, productLabel: 'Sharbati 1kg', jobId }],
  })
  await makeChallan(orgId, {
    status: 'dispatched', dispatchedAt: new Date('2026-07-10T03:00:00Z'), // before end of due day
    lines: [{ jobId, dispatchedUnits: 100 }],
  })
  const o = await computeOutcome7d(orgId, now)
  assert.equal(o.lines.total, 1)
  assert.equal(o.lines.onTime, 1)
  assert.equal(o.onTimeRate, 100)
  assert.equal(o.lagged.length, 0)
})

test('a short line is lagged with a kg gap', async () => {
  await connectDB()
  const orgId = 'oc-2'
  const jobId = new mongoose.Types.ObjectId()
  const due = new Date('2026-07-10T06:00:00Z')
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-2', clientName: 'Zepto', dispatchTargetDate: due,
    lines: [{ clientSku: 'S1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi Atta', jobId }],
  })
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: new Date('2026-07-10T03:00:00Z'), lines: [{ jobId, dispatchedUnits: 60 }] })
  const o = await computeOutcome7d(orgId, now)
  assert.equal(o.onTimeRate, 0)
  assert.equal(o.lagged.length, 1)
  assert.equal(o.lagged[0].product, 'Ragi Atta 1kg') // SKU name incl. pack size
  assert.equal(o.lagged[0].reason, 'short')
  assert.equal(o.lagged[0].gapKg, 40) // (100−60)×1000/1000
})
