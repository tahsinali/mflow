import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask } from './services/taskEngine'

const ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-gating', isTest: true,
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Force the inv task through (set in_progress + assignedTo before completing, mirroring gi setup)
  const inv = await Task.findOne({ jobId: job._id, taskType: 'inv_receive_grain' })
  await Task.findByIdAndUpdate(inv!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(inv!._id.toString(), { method: 'tap_done' }, 'u1', 'U1')

  const gi = await Task.findOne({ jobId: job._id, taskType: 'qm_grain_inspection' })
  await Task.findByIdAndUpdate(gi!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(gi!._id.toString(), { result: 'fail', moisture: 20 }, 'u1', 'U1')

  const after = await ProductionJob.findById(job._id)
  const millSetup = await Task.findOne({ jobId: job._id, taskType: 'miller_mill_setup' })
  console.log('job.status =', after!.status, '(expect qc_hold)')
  console.log('mill_setup.status =', millSetup!.status, '(expect locked — NOT unlocked)')

  await Task.deleteMany({ jobId: job._id })
  await ProductionJob.findByIdAndDelete(job._id)
  process.exit(after!.status === 'qc_hold' && millSetup!.status === 'locked' ? 0 : 1)
}
main().catch(e => { console.error(e); process.exit(1) })
