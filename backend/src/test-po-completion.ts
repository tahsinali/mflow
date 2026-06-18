import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { maybeCompletePo, reopenPo, startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-completion'
async function main() {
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

  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  console.log('test-po-completion: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
