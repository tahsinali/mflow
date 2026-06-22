import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'

test('GrainLot defaults: open/pass, isTest false', async () => {
  await connectDB()
  const lot = await GrainLot.create({
    orgId: 'qa', rawMaterialId: new mongoose.Types.ObjectId(), lotId: 'GRN-WH-001',
    qtyReceived: 500, qc: { result: 'pass' }, receivedBy: 'qa',
  })
  assert.equal(lot.get('status'), 'open')
  assert.equal(lot.get('qc')?.result, 'pass')
  assert.equal(lot.get('isTest'), false)
  assert.equal(lot.get('qtyReceived'), 500)
})
