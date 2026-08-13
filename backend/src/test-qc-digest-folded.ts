// Phase 2B: the daily QC "proceed w/o test" integrity digest must see the metal-detection CCP now that
// it is folded onto the Pack card — a Pack card with metalDetection==='not_tested' is a skipped CCP,
// and a legacy Pack card (no metalDetection) must NOT inflate the denominator.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import ProductionJob from './models/ProductionJob'
import { qcNotTestedDigest } from './services/qcDigest'

const ORG = 'org-qc-digest-folded'

async function doneTask(taskType: string, completionData: Record<string, unknown>) {
  const job = await ProductionJob.create({
    orgId: ORG, product: 'X', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 't',
  })
  await Task.create({
    orgId: ORG, jobId: job._id, taskType, roleRequired: 'packer', sequence: 1,
    status: 'done', completedAt: new Date(), completionData,
  })
}

test('folded Pack-card gate: metalDetection not_tested counts as a skipped test; done MD does not', async () => {
  await connectDB()
  // A tested Pack card (MD pass) and a skipped one (MD not_tested).
  await doneTask('packer_box_and_carton', { result: 'pass', metalDetection: 'pass' })
  await doneTask('packer_box_and_carton', { result: 'pass', metalDetection: 'not_tested' })
  // A legacy in-flight Pack card carries NO metalDetection — it must be excluded entirely (its MD comes
  // from a separate qm_qc_gate_2), so it neither inflates the denominator nor counts as skipped.
  await doneTask('packer_box_and_carton', { method: 'box_carton', packedUnits: 10 })

  const res = await qcNotTestedDigest(ORG)
  assert.equal(res.tested, 2, 'only the two Pack cards that carried the MD CCP count as testing tasks')
  assert.equal(res.notTested, 1, 'the not_tested metal-detection CCP is counted as skipped')
  assert.equal(res.flagged, true, 'a skipped CCP raises the digest flag')
})
