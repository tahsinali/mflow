import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { maybeCompletePo, reopenPo, startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-completion'

test('po completes only when all active jobs dispatched', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const future = new Date(startOfTodayIST().getTime() + 5 * 864e5)
  const mk = (status: string) => ProductionJob.create({
    orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: future, grainVariety: 'ragi', status: status as any, createdBy: 'qa',
  })
  const j1 = await mk('dispatched')
  const j2 = await mk('in_progress')
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA', poExpiryDate: future, status: 'created', createdJobIds: [j1._id, j2._id], createdBy: 'qa' })

  await maybeCompletePo(ORG, String(j1._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created', 'one in-progress -> not completed')

  await ProductionJob.findByIdAndUpdate(j2._id, { status: 'dispatched' })
  await maybeCompletePo(ORG, String(j2._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'completed', 'all dispatched -> completed')

  await reopenPo(ORG, String(po._id), future, 'qa')
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created', 'reopen completed -> created')

  // All-cancelled jobs -> PO must NOT complete (active.length === 0 guard)
  const cj = await ProductionJob.create({ orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: future, grainVariety: 'ragi', status: 'cancelled' as any, createdBy: 'qa' })
  const cpo = await PoDraft.create({ orgId: ORG, poNumber: 'QA-C', poExpiryDate: future, status: 'created', createdJobIds: [cj._id], createdBy: 'qa' })
  await maybeCompletePo(ORG, String(cj._id))
  assert.equal((await PoDraft.findById(cpo._id))!.get('status'), 'created', 'all-cancelled -> not completed')

  // A dispatched-but-short job that still OWES a makeup (shortfall > 0, no remainder spawned) keeps the
  // PO open so "Produce remainder" stays available. Only once the makeup is spawned (remainderJobId set)
  // does the PO complete.
  const sj = await ProductionJob.create({ orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: future, grainVariety: 'ragi', status: 'dispatched' as any, targetUnits: 628, packedUnits: 251, shortfallUnits: 377, createdBy: 'qa' })
  const spo = await PoDraft.create({ orgId: ORG, poNumber: 'QA-S', poExpiryDate: future, status: 'created', createdJobIds: [sj._id], createdBy: 'qa' })
  await maybeCompletePo(ORG, String(sj._id))
  assert.equal((await PoDraft.findById(spo._id))!.get('status'), 'created', 'short job owing a makeup -> not completed')

  await ProductionJob.findByIdAndUpdate(sj._id, { remainderJobId: j1._id })
  await maybeCompletePo(ORG, String(sj._id))
  assert.equal((await PoDraft.findById(spo._id))!.get('status'), 'completed', 'makeup spawned -> PO completes')
})
