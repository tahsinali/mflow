import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { startOfTodayIST, sweepExpiredPos, reopenPo } from './services/poExpiry'

const ORG = 'qa-po-expiry'

async function reset() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
  ])
}

async function makePo(opts: { expiryDaysFromNow: number; jobStatus: string; poStatus?: string }) {
  const expiry = new Date(startOfTodayIST().getTime() + opts.expiryDaysFromNow * 864e5)
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Test', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: expiry, grainVariety: 'sharbati', status: opts.jobStatus as any, createdBy: 'qa',
  })
  const openTask = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_open', roleRequired: 'miller', status: 'ready' as any, sequence: 1 })
  const po = await PoDraft.create({
    orgId: ORG, poNumber: 'QA-PO', poExpiryDate: expiry, status: (opts.poStatus ?? 'created') as any,
    createdJobIds: [job._id], createdBy: 'qa',
  })
  return { poId: String(po._id), jobId: String(job._id), openTaskId: String(openTask._id) }
}

// Expiry is now non-destructive: a past-due PO stays fully open (status unchanged, jobs + tasks
// untouched) so records can be logged late for bookkeeping. The sweep only REPORTS past-due open POs.
test('expiry sweep is non-destructive: past-due POs stay open + workable', async () => {
  await connectDB()
  await reset()
  assert.ok(startOfTodayIST().getTime() <= Date.now(), 'start-of-today IST should be <= now')

  const a = await makePo({ expiryDaysFromNow: -1, jobStatus: 'in_progress' }) // past due
  const b = await makePo({ expiryDaysFromNow: -1, jobStatus: 'completed' })    // past due, produced
  await makePo({ expiryDaysFromNow: 5, jobStatus: 'in_progress' })             // future — not reported

  const r = await sweepExpiredPos(ORG)
  assert.deepEqual(r.expiredPoIds.sort(), [a.poId, b.poId].sort(), 'reports past-due open POs, not future ones')

  // Nothing is mutated: POs stay open, jobs + tasks untouched.
  assert.equal((await PoDraft.findById(a.poId))!.get('status'), 'created', 'PO stays open')
  assert.ok(!(await PoDraft.findById(a.poId))!.get('expiredAt'), 'no expiredAt stamped')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'in_progress', 'job not halted')
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'ready', 'task not halted')

  assert.deepEqual((await sweepExpiredPos(ORG)).expiredPoIds.sort(), [a.poId, b.poId].sort(), 'idempotent — still just reports')
})

// reopenPo still exists for POs that expired under the OLD destructive sweep (legacy data + the
// one-off backfill that reopens them). It restores the halted jobs/tasks and reopens the PO.
test('reopenPo restores a legacy-expired PO and its halted jobs/tasks', async () => {
  await connectDB()
  await reset()
  const expiry = new Date(startOfTodayIST().getTime() - 864e5)
  const job = await ProductionJob.create({ orgId: ORG, product: 'Test', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: expiry, grainVariety: 'sharbati', status: 'expired' as any, statusBeforeExpiry: 'in_progress', createdBy: 'qa' })
  const task = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_open', roleRequired: 'miller', status: 'expired' as any, statusBeforeExpiry: 'ready', sequence: 1 })
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA-PO', poExpiryDate: expiry, status: 'expired' as any, expiredAt: new Date(), createdJobIds: [job._id], createdBy: 'qa' })

  await assert.rejects(reopenPo(ORG, String(po._id), new Date(startOfTodayIST().getTime() - 864e5), 'qa'), /invalid_expiry_date/)
  const newDate = new Date(startOfTodayIST().getTime() + 7 * 864e5)
  await reopenPo(ORG, String(po._id), newDate, 'qa')

  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created')
  assert.equal((await PoDraft.findById(po._id))!.get('expiredAt'), null)
  assert.equal((await ProductionJob.findById(job._id))!.get('status'), 'in_progress')
  assert.equal((await ProductionJob.findById(job._id))!.get('statusBeforeExpiry'), null)
  assert.equal((await Task.findById(task._id))!.get('status'), 'ready')

  await assert.rejects(reopenPo(ORG, String(po._id), newDate, 'qa'), /not_expired/)
})
