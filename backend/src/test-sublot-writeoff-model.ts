import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import SubLot from './models/SubLot'

test('SubLot: writeOffKg defaults to 0 and audit fields persist', async () => {
  await connectDB()
  const bare = await SubLot.create({ orgId: 'wo', index: 1, kg: 100, quality: 'normal', createdBy: 'qa' } as any)
  assert.equal(bare.get('writeOffKg'), 0, 'writeOffKg defaults to 0')

  await SubLot.findByIdAndUpdate(bare._id, { $inc: { writeOffKg: 30 }, $set: { writeOffReason: 'physical reconciliation 2026-08-12', writeOffBy: 'pm-1', writeOffAt: new Date() } })
  const after = await SubLot.findById(bare._id).lean() as any
  assert.equal(after.writeOffKg, 30)
  assert.equal(after.writeOffReason, 'physical reconciliation 2026-08-12')
  assert.equal(after.writeOffBy, 'pm-1')
  assert.ok(after.writeOffAt instanceof Date)
})
