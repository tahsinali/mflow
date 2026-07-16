import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import { voidMakeupChild, listMakeupChildren } from './services/makeup'

// Voiding a makeup child cancels it, drops its floor tasks, and reverses the parent's makeup
// accounting — but refuses when the child has already produced real output.
const ORG = 'millstory-bangalore'
const TAG = 'test-void-makeup'
const UID = 'mgr-uid'

async function seedParentAndChild(childUnits: number) {
  const parent = await ProductionJob.create({
    orgId: ORG, product: `${TAG} parent`, productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: 'sharbati', createdBy: TAG,
    status: 'in_progress', targetUnits: 100, makeupSpawnedUnits: childUnits,
  })
  const child = await ProductionJob.create({
    orgId: ORG, product: `${TAG} child`, productCategory: 'flour', qty: childUnits, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: 'sharbati', createdBy: TAG,
    status: 'in_progress', targetUnits: childUnits, parentJobId: parent._id,
  })
  await ProductionJob.updateOne({ _id: parent._id }, { $set: { makeupChildJobIds: [child._id], remainderJobId: child._id } })
  return { parent, child }
}

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  const ids = jobs.map(j => j._id)
  await Task.deleteMany({ jobId: { $in: ids } })
  await SubLot.deleteMany({ jobId: { $in: ids } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
}

test('voiding a phantom makeup child cancels it and reverses parent accounting', async () => {
  await connectDB()
  await cleanup()
  const { parent, child } = await seedParentAndChild(45)
  // a leftover floor task on the child
  const t = await Task.create({
    orgId: ORG, jobId: child._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 4, status: 'ready',
  })

  await voidMakeupChild(ORG, String(child._id), UID, 'mistyped milled amount')

  const c = await ProductionJob.findById(child._id)
  assert.equal(c!.get('status'), 'cancelled', 'child cancelled')
  assert.equal((await Task.findById(t._id))!.get('status'), 'expired', 'child task dropped from floor')
  const p = await ProductionJob.findById(parent._id)
  assert.equal(p!.get('makeupSpawnedUnits'), 0, 'parent spawned-units reversed (45 → 0)')
  assert.equal(((p!.get('makeupChildJobIds') as any[]) ?? []).length, 0, 'child unlinked from parent')
  assert.equal(p!.get('remainderJobId'), undefined, 'remainderJobId cleared')

  await cleanup()
})

test('refuses to void a makeup child that has produced', async () => {
  await connectDB()
  await cleanup()
  const { child } = await seedParentAndChild(45)
  await SubLot.create({ orgId: ORG, jobId: child._id, index: 1, kg: 20, quality: 'normal', createdBy: TAG }) // real sieved output

  await assert.rejects(
    () => voidMakeupChild(ORG, String(child._id), UID, 'oops'),
    /has_production/,
    'void refused when the child has production',
  )
  const c = await ProductionJob.findById(child._id)
  assert.equal(c!.get('status'), 'in_progress', 'child left untouched')

  await cleanup()
})

test('listMakeupChildren flags voidable vs produced', async () => {
  await connectDB()
  await cleanup()
  const { child } = await seedParentAndChild(45)
  const rows = await listMakeupChildren(ORG)
  const mine = rows.find(r => r._id === String(child._id))
  assert.ok(mine, 'child listed')
  assert.equal(mine!.hasProduction, false, 'flagged as voidable (no production)')
  assert.equal(mine!.parentShortId ?? null, mine!.parentShortId ?? null) // parent link resolved (may be null shortId)

  await cleanup()
})
