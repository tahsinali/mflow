import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as, makeJob, makeTask } from './test/http'

// Grain-inspection photo evidence is mandatory when the grain is actually tested (pass/reject), but a
// "Proceed w/o test" verdict (result:'not_tested') has no reading to evidence, so it must NOT be forced
// to carry a photo. Gate lives in POST /tasks/:id/complete for qm_grain_inspection + qm_incoming_goods_check.

const PHOTO = [{ url: 'https://storage.googleapis.com/x.jpg', tag: 'sample' }]

async function inspectionTask(orgId: string, taskType: string) {
  const job = await makeJob(orgId, { grainVariety: 'ragi', targetUnits: 10 })
  return makeTask(orgId, { jobId: job._id, taskType, roleRequired: 'quality_manager', status: 'in_progress', assignedTo: 'qm-x' })
}
const complete = (orgId: string, taskId: string, completionData: Record<string, unknown>) =>
  as({ roles: ['quality_manager'], orgId, uid: 'qm-x' }).post(`/api/tasks/${taskId}/complete`).send({ completionData })

for (const taskType of ['qm_grain_inspection', 'qm_incoming_goods_check']) {
  test(`${taskType}: PASS with no photo is rejected (inspection_photo_required)`, async () => {
    await connectDB()
    const orgId = `photo-req-${taskType}`
    const task = await inspectionTask(orgId, taskType)
    const res = await complete(orgId, String(task._id), { result: 'pass' })
    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'inspection_photo_required')
  })

  test(`${taskType}: NOT-TESTED with no photo is NOT forced to carry one`, async () => {
    await connectDB()
    const orgId = `photo-nt-${taskType}`
    const task = await inspectionTask(orgId, taskType)
    const res = await complete(orgId, String(task._id), { result: 'not_tested' })
    assert.notEqual(res.body.error, 'inspection_photo_required', 'not_tested must not trip the photo gate')
  })

  test(`${taskType}: PASS with a photo clears the gate`, async () => {
    await connectDB()
    const orgId = `photo-ok-${taskType}`
    const task = await inspectionTask(orgId, taskType)
    const res = await complete(orgId, String(task._id), { result: 'pass', inspectionPhotos: PHOTO })
    assert.notEqual(res.body.error, 'inspection_photo_required')
  })
}
