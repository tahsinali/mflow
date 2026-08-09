import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask, startTask } from './services/taskEngine'

// Sieving must stay LOCKED until milling STARTS (startsAfter gate), even after grain inspection is done.
const ORG = 'millstory-bangalore'

// Milling/sieving are no longer part of a NEW in-house job's task graph (production is now
// plan-driven — packingOnlyWorkflow); the startsAfter mechanism this test exercises still lives in
// flourWorkflow and is still used by `millingOnly` (make-to-stock) jobs, so the fixture uses one of
// those to reach the same miller_milling → siever_sieve_run start-gate wiring.
test('sieve run stays locked until milling starts (start-gate)', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour (startgate test)', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-startgate', millingOnly: true,
  } as any)
  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Sieve Setup is folded into the Sieve Run card now, so the Sieve Run carries the start-gate.
  const sieve = () => Task.findOne({ jobId: job._id, taskType: 'siever_sieve_run' })
  assert.equal((await sieve())!.get('startsAfter'), 'miller_milling', 'sieve run carries the start-gate')
  assert.equal((await sieve())!.get('status'), 'locked', 'sieve run starts locked')

  // Complete grain inspection (not a gating task) -> milling unlocks, but sieving must NOT (milling not started).
  const gi = await Task.findOne({ jobId: job._id, taskType: 'qm_grain_inspection' })
  await Task.findByIdAndUpdate(gi!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(gi!._id.toString(), { result: 'pass' }, 'u1', 'U1')

  const mill = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })
  assert.equal(mill!.get('status'), 'ready', 'milling is ready after grain inspection')
  assert.equal((await sieve())!.get('status'), 'locked', 'sieve run STILL locked — milling not started yet')

  // Start milling -> start-gate fires -> sieving unlocks.
  await startTask(mill!._id.toString(), 'u2', 'U2', ORG)
  assert.equal((await sieve())!.get('status'), 'ready', 'sieve run unlocks once milling starts')
})
