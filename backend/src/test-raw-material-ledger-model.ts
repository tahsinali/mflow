import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterialLedger from './models/RawMaterialLedger'

test('RawMaterialLedger: required fields, isTest false default', async () => {
  await connectDB()
  const row = await RawMaterialLedger.create({
    orgId: 'qa', rawMaterialId: new mongoose.Types.ObjectId(), lotId: 'GRN-WH-001',
    delta: 500, reason: 'receipt', createdBy: 'qa',
  })
  assert.equal(row.get('delta'), 500)
  assert.equal(row.get('reason'), 'receipt')
  assert.equal(row.get('isTest'), false)
})
