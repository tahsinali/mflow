import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import SubLot from './models/SubLot'

// Plan-driven milling (Task 1): SubLot must support job-less, variety-keyed flour lots — the siever
// records a lot straight to the variety pool (no ProductionJob), carrying grain provenance + planned
// day directly on the lot instead of joining through a job. Append-only correction fields let a later
// task reverse/replace a lot without mutating history.

test('SubLot: a job-less variety-keyed flour lot saves with direct variety + provenance', async () => {
  await connectDB()
  const orgId = 'test-flour-pool-jobless'
  await SubLot.deleteMany({ orgId })

  const grainLotId = new mongoose.Types.ObjectId()
  const doc = await SubLot.create({
    orgId,
    index: 1, // existing required field, untouched by this task — job-less lots still need a value
    variety: 'sharbati',
    grainLotId,
    grainUsedKg: 1120,
    kg: 980,
    chokerKg: 140,
    quality: 'normal',
    plannedForDay: '2026-08-09',
    createdBy: 'siever-uid',
  } as any)

  assert.ok(!doc.get('jobId'), 'expected jobId to be absent')
  assert.equal(doc.get('variety'), 'sharbati', 'variety not persisted')
  assert.equal(String(doc.get('grainLotId')), String(grainLotId), 'grainLotId not persisted')
  assert.equal(doc.get('grainUsedKg'), 1120, 'grainUsedKg not persisted')
  assert.equal(doc.get('kg'), 980, 'kg not persisted')
  assert.equal(doc.get('plannedForDay'), '2026-08-09', 'plannedForDay not persisted')
  assert.ok(!doc.get('reversedAt'), 'a new lot should not be reversed')

  await SubLot.deleteMany({ orgId })
})

test('SubLot: append-only correction fields (reversedAt/reversedBy/correctionOf) persist', async () => {
  await connectDB()
  const orgId = 'test-flour-pool-jobless'
  await SubLot.deleteMany({ orgId })

  const original = await SubLot.create({
    orgId, index: 1, variety: 'ragi', kg: 500, quality: 'normal', plannedForDay: '2026-08-09', createdBy: 'siever-uid',
  } as any)

  const reversedAt = new Date()
  const correction = await SubLot.create({
    orgId, index: 2, variety: 'ragi', kg: 500, quality: 'normal', plannedForDay: '2026-08-09', createdBy: 'siever-uid',
    reversedAt, reversedBy: 'supervisor-uid', correctionOf: original._id,
  } as any)

  assert.equal(correction.get('reversedBy'), 'supervisor-uid', 'reversedBy not persisted')
  assert.equal(correction.get('reversedAt')?.getTime(), reversedAt.getTime(), 'reversedAt not persisted')
  assert.equal(String(correction.get('correctionOf')), String(original._id), 'correctionOf not persisted')

  await SubLot.deleteMany({ orgId })
})
