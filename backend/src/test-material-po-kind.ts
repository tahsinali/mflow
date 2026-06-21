import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import mongoose from 'mongoose'
import MaterialPO from './models/MaterialPO'

test('MaterialPO.kind defaults to packing (back-compat) and accepts raw', async () => {
  await connectDB()
  const vendorId = new mongoose.Types.ObjectId()
  const matId = new mongoose.Types.ObjectId()
  const packing = await MaterialPO.create({ orgId: 'qa', vendorId, poNumber: 'PM-1', createdBy: 'qa',
    lines: [{ materialId: matId, qtyOrdered: 10 }] })
  assert.equal(packing.get('kind'), 'packing') // existing call sites stay packing

  const raw = await MaterialPO.create({ orgId: 'qa', vendorId, poNumber: 'RM-1', createdBy: 'qa', kind: 'raw',
    lines: [{ materialId: matId, qtyOrdered: 500 }] })
  assert.equal(raw.get('kind'), 'raw')
})
