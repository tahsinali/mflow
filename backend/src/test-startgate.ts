import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask, startTask } from './services/taskEngine'

// Sieving must stay LOCKED until milling STARTS (startsAfter gate), even after grain inspection is done.
const ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour (startgate test)', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-startgate', isTest: true,
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')

  const sieve = () => Task.findOne({ jobId: job._id, taskType: 'siever_sieve_setup' })
  assert.equal((await sieve())!.get('startsAfter'), 'miller_milling', 'sieve setup carries the start-gate')
  assert.equal((await sieve())!.get('status'), 'locked', 'sieve setup starts locked')

  // Complete grain inspection (not a gating task) -> milling unlocks, but sieving must NOT (milling not started).
  const gi = await Task.findOne({ jobId: job._id, taskType: 'qm_grain_inspection' })
  await Task.findByIdAndUpdate(gi!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(gi!._id.toString(), { result: 'pass' }, 'u1', 'U1')

  const mill = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })
  assert.equal(mill!.get('status'), 'ready', 'milling is ready after grain inspection')
  assert.equal((await sieve())!.get('status'), 'locked', 'sieve setup STILL locked — milling not started yet')

  // Start milling -> start-gate fires -> sieving unlocks.
  await startTask(mill!._id.toString(), 'u2', 'U2', ORG)
  assert.equal((await sieve())!.get('status'), 'ready', 'sieve setup unlocks once milling starts')

  await Task.deleteMany({ jobId: job._id })
  await ProductionJob.findByIdAndDelete(job._id)
  console.log('test-startgate: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
