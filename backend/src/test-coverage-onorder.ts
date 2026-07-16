import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import MaterialPO from './models/MaterialPO'
import { computeCoverage } from './services/stockoutForecastDb'

// Material Coverage rows carry `onOrder` = Σ(qtyOrdered − qtyReceived) over PLACED material POs
// (approved/sent/partially_received), so the Daily Review bar can show "short, but a PO is on the way".

let orgId: string
beforeEach(async () => { await connectDB(); orgId = `cov-oo-${new mongoose.Types.ObjectId()}` })

type PoStatus = 'draft' | 'pending_approval' | 'approved' | 'sent' | 'partially_received' | 'received' | 'closed'
const po = (status: PoStatus, materialId: unknown, qtyOrdered: number, qtyReceived: number, poNumber: string) =>
  MaterialPO.create({ orgId, vendorId: new mongoose.Types.ObjectId(), kind: 'raw', status, poNumber,
    createdBy: 'seed', lines: [{ materialId, qtyOrdered, qtyReceived, estUnitCost: 10 }] })

const rowFor = async (matId: unknown) =>
  (await computeCoverage(orgId, new Date())).materials.find(m => m.inputId === String(matId))

test('sums remaining qty from placed POs and lists their PO numbers', async () => {
  const mat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', category: 'grain', active: true, createdBy: 'seed' })
  await po('approved', mat._id, 100, 30, 'RM-1')            // 70 remaining
  await po('partially_received', mat._id, 50, 10, 'RM-2')   // 40 remaining
  const row = await rowFor(mat._id)
  expect(row?.onOrder).toBe(110)
  expect(row?.onOrderPos?.sort()).toEqual(['RM-1', 'RM-2'])
})

test('excludes not-yet-placed (draft/pending) and fully-received lines', async () => {
  const mat = await RawMaterial.create({ orgId, name: 'Ragi', varietyKey: 'ragi', category: 'grain', active: true, createdBy: 'seed' })
  await po('draft', mat._id, 100, 0, 'RM-D')               // not placed
  await po('pending_approval', mat._id, 100, 0, 'RM-P')    // not placed
  await po('sent', mat._id, 80, 80, 'RM-DONE')             // fully received → 0 remaining
  const row = await rowFor(mat._id)
  expect(row?.onOrder).toBe(0)
  expect(row?.onOrderPos).toEqual([])
})
