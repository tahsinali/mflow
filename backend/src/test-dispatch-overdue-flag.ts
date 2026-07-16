import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import SystemFlag from './models/SystemFlag'
import { sweepDispatchOverdue } from './services/watchtowerData'

// A fixed "now" at 14:30 IST (09:00 UTC) on 2026-07-06 → past the 1 PM cutoff that day.
const NOW = new Date('2026-07-06T09:00:00.000Z')
const DUE_TODAY = new Date('2026-07-06T07:30:00.000Z') // 1 PM IST on the same day

async function mkJob(orgId: string, shortId: string, dispatchState: string, deadline: Date) {
  return ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'completed', shortId, deliveryDeadline: deadline, dispatchState, isTest: false,
    productionMode: 'in_house', createdBy: 'qa' } as any)
}

test('flags a not-dispatched job due today once past 1 PM; idempotent', async () => {
  await connectDB()
  const orgId = 'disp-od'
  const j = await mkJob(orgId, 'OD1', 'not_dispatched', DUE_TODAY)
  const n = await sweepDispatchOverdue(orgId, NOW)
  assert.equal(n, 1)
  const f = await SystemFlag.find({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(f.length, 1)
  assert.equal(await sweepDispatchOverdue(orgId, NOW), 0) // no duplicate
})

test('does NOT flag a job already dispatched, or one due a later day', async () => {
  await connectDB()
  const orgId = 'disp-od2'
  await mkJob(orgId, 'OD2', 'dispatched', DUE_TODAY)
  await mkJob(orgId, 'OD3', 'not_dispatched', new Date('2026-07-08T07:30:00.000Z')) // due later
  assert.equal(await sweepDispatchOverdue(orgId, NOW), 0)
})

test('does NOT flag before 1 PM IST', async () => {
  await connectDB()
  const orgId = 'disp-od3'
  await mkJob(orgId, 'OD4', 'not_dispatched', DUE_TODAY)
  const before1pm = new Date('2026-07-06T05:00:00.000Z') // 10:30 IST
  assert.equal(await sweepDispatchOverdue(orgId, before1pm), 0)
})

test('auto-resolves the flag once the job dispatches (even before 1 PM)', async () => {
  await connectDB()
  const orgId = 'disp-od-resolve'
  const j = await mkJob(orgId, 'OD6', 'not_dispatched', DUE_TODAY)
  assert.equal(await sweepDispatchOverdue(orgId, NOW), 1)
  const open = await SystemFlag.findOne({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(j._id) })
  assert.ok(open, 'flag raised')

  // The challan goes out (a morning dispatch the next sweep sees).
  await ProductionJob.findByIdAndUpdate(j._id, { dispatchState: 'dispatched' })
  const before1pm = new Date('2026-07-07T05:00:00.000Z') // next day, 10:30 IST — before cutoff
  await sweepDispatchOverdue(orgId, before1pm)
  const still = await SystemFlag.findOne({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(still, null, 'flag auto-resolved after dispatch')
  const resolved = await SystemFlag.findOne({ orgId, type: 'dispatch_overdue', status: 'resolved', 'payload.jobId': String(j._id) })
  assert.equal(resolved!.get('resolvedBy'), 'system')
})

test('does NOT flag a milling-only (to-stock) job — it is never dispatched — but DOES flag a normal job', async () => {
  await connectDB()
  const orgId = 'disp-od-millonly'
  const millingOnly = await ProductionJob.create({ orgId, product: 'Milling: sharbati', productCategory: 'flour',
    qty: 100, unit: 'kg', status: 'completed', shortId: 'MO-OD1', deliveryDeadline: DUE_TODAY,
    dispatchState: 'not_dispatched', isTest: false, productionMode: 'in_house', millingOnly: true,
    createdBy: 'qa' } as any)
  const normal = await mkJob(orgId, 'OD5', 'not_dispatched', DUE_TODAY)

  const n = await sweepDispatchOverdue(orgId, NOW)
  assert.equal(n, 1, 'only the normal job is flagged')

  const millOnlyFlag = await SystemFlag.find({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(millingOnly._id) })
  assert.equal(millOnlyFlag.length, 0, 'milling-only job never raises a dispatch_overdue flag')

  const normalFlag = await SystemFlag.find({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(normal._id) })
  assert.equal(normalFlag.length, 1, 'normal job is still flagged — proves the filter, not some other condition, excludes milling-only')
})
