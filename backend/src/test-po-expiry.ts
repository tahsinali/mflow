import 'dotenv/config'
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Test', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: expiry, grainVariety: 'sharbati', status: opts.jobStatus as any, createdBy: 'qa',
  })
  const openTask = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_open', roleRequired: 'miller', status: 'ready' as any, sequence: 1 })
  const doneTask = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_done', roleRequired: 'miller', status: 'done' as any, sequence: 2 })
  const po = await PoDraft.create({
    orgId: ORG, poNumber: 'QA-PO', poExpiryDate: expiry, status: (opts.poStatus ?? 'created') as any,
    createdJobIds: [job._id], createdBy: 'qa',
  })
  return { poId: String(po._id), jobId: String(job._id), openTaskId: String(openTask._id), doneTaskId: String(doneTask._id) }
}

async function main() {
  await connectDB()
  await reset()

  assert.ok(startOfTodayIST().getTime() <= Date.now(), 'start-of-today IST should be <= now')

  const a = await makePo({ expiryDaysFromNow: -1, jobStatus: 'in_progress' })
  const b = await makePo({ expiryDaysFromNow: -1, jobStatus: 'completed' })
  const c = await makePo({ expiryDaysFromNow: 0, jobStatus: 'in_progress' })

  const r1 = await sweepExpiredPos(ORG)
  assert.deepEqual(r1.expiredPoIds.sort(), [a.poId].sort(), 'only past-due unfinished PO expires')

  const poA = await PoDraft.findById(a.poId)
  assert.equal(poA!.get('status'), 'expired')
  assert.ok(poA!.get('expiredAt'))
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'expired')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('statusBeforeExpiry'), 'in_progress')
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'expired')
  assert.equal((await Task.findById(a.openTaskId))!.get('statusBeforeExpiry'), 'ready')
  assert.equal((await Task.findById(a.doneTaskId))!.get('status'), 'done', 'done task untouched')

  assert.equal((await PoDraft.findById(b.poId))!.get('status'), 'created', 'all-completed PO not expired')
  assert.equal((await PoDraft.findById(c.poId))!.get('status'), 'created', 'due-today PO not expired')

  assert.deepEqual((await sweepExpiredPos(ORG)).expiredPoIds, [], 'second sweep is a no-op')

  await assert.rejects(reopenPo(ORG, a.poId, new Date(startOfTodayIST().getTime() - 864e5), 'qa'), /invalid_expiry_date/)
  const newDate = new Date(startOfTodayIST().getTime() + 7 * 864e5)
  await reopenPo(ORG, a.poId, newDate, 'qa')
  assert.equal((await PoDraft.findById(a.poId))!.get('status'), 'created')
  assert.equal((await PoDraft.findById(a.poId))!.get('expiredAt'), null)
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'in_progress')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('statusBeforeExpiry'), null)
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'ready')

  await assert.rejects(reopenPo(ORG, b.poId, newDate, 'qa'), /not_expired/)

  await reset()
  console.log('test-po-expiry: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
