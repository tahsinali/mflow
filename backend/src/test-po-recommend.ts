import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { recommendForPo } from './services/poMonitor'
import { startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-recommend'
async function main() {
  await connectDB()
  delete process.env.ANTHROPIC_API_KEY   // force graceful degradation (no LLM call)
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG })])
  const sot = startOfTodayIST().getTime()
  const job = await ProductionJob.create({ orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: new Date(sot), grainVariety: 'ragi', status: 'in_progress' as any, createdBy: 'qa' })
  await Task.create({ orgId: ORG, jobId: job._id, taskType: 'miller_x', roleRequired: 'miller', status: 'ready' as any, dueDate: new Date(sot - 864e5), sequence: 1 })
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA', poExpiryDate: new Date(sot), status: 'created', createdJobIds: [job._id], createdBy: 'qa' })

  const r = await recommendForPo(ORG, String(po._id))
  assert.equal(r.riskLevel, 'behind', 'degraded risk reflects the overdue task')
  assert.deepEqual(r.actions, [], 'no API key -> empty actions')
  const stored = (await PoDraft.findById(po._id))!.get('recommendation')
  assert.ok(stored && stored.generatedAt, 'recommendation cached on PO')
  assert.equal(stored.riskLevel, 'behind')
  assert.ok(stored.stateSignature, 'state signature stored')

  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG })])
  console.log('test-po-recommend: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
