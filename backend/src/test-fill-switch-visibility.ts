import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import User from './models/User'
import { as, makeJob } from './test/http'

// I1 regression: a manual-only packer who switches their own in-progress fill task to `machine`
// (fillMethodOverridden: true) must still see it on their /my queue — the skill-VISIBILITY gate
// must not re-hide a task the COMPLETE-gate already exempted. See docs/superpowers/sdd/task-4-report.md.

test('owner still sees their own in-progress overridden fill task on /my (skill gate does not hide it)', async () => {
  await connectDB()
  const orgId = 'fsv-pos', uid = 'manualonly-pos'
  await User.create({ firebaseUid: uid, orgId, email: 'p@x.io', displayName: 'Manual Only', roles: ['packer'], skills: ['manual_fill'] } as any)
  const job = await makeJob(orgId, { targetUnits: 1000, packSizeGrams: 1000 })
  const t = await Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'in_progress', assignedTo: uid, assignedToName: 'Manual Only',
    fillMethod: 'machine', fillMethodOverridden: true,
    volume: 1000, unitBasis: 'units', expectedMinutes: 55,
  } as any)

  const res = await as({ roles: ['packer'], orgId, uid }).get('/api/tasks/my')
  assert.equal(res.status, 200)
  const ids = res.body.map((o: any) => String(o._id))
  assert.ok(ids.includes(String(t._id)), `expected own in-progress overridden task to be visible, got ids: ${JSON.stringify(ids)}`)
})

test('a ready machine-fill task is still hidden from a manual-only packer (visibility gate intact for ready tasks)', async () => {
  await connectDB()
  const orgId = 'fsv-neg', uid = 'manualonly-neg'
  await User.create({ firebaseUid: uid, orgId, email: 'n@x.io', displayName: 'Manual Only', roles: ['packer'], skills: ['manual_fill'] } as any)
  const job = await makeJob(orgId, { targetUnits: 1000, packSizeGrams: 1000 })
  const t = await Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'ready', fillMethod: 'machine',
    volume: 1000, unitBasis: 'units', expectedMinutes: 55,
  } as any)

  const res = await as({ roles: ['packer'], orgId, uid }).get('/api/tasks/my')
  assert.equal(res.status, 200)
  const ids = res.body.map((o: any) => String(o._id))
  assert.ok(!ids.includes(String(t._id)), `expected unassigned ready machine-fill task to stay hidden from manual-only packer, got ids: ${JSON.stringify(ids)}`)
})
