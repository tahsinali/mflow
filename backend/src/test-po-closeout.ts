import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoCloseout from './models/PoCloseout'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import { computeMlot, writeCloseoutsForRun } from './services/poCloseout'

const ORG = 'test-closeout'

test('PoCloseout: create + unique (orgId, poNumber, clientGstin)', async () => {
  await connectDB()
  await PoCloseout.init()
  await PoCloseout.deleteMany({ orgId: ORG })
  const doc = await PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
    closeReason: 'all_dispatched', closedAt: new Date('2026-07-03'),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
    receivedValue: 10500, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [],
  })
  expect(doc.get('mlotTotal')).toBe(0)
  await expect(PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'expired',
    closedAt: new Date(), orderedUnits: 1, orderedValue: 1, dispatchedUnits: 0,
    dispatchedValue: 0, dispatchGap: 1, mlotTotal: 1, challanIds: [],
  })).rejects.toThrow()
})

test('computeMlot: dispatch gap on shortfall, recon gap shortfall-only, excess never credits', () => {
  // fully dispatched, no GRN yet
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: null }))
    .toEqual({ dispatchGap: 0, reconGap: null, mlotTotal: 0 })
  // expired with 300 undispatched
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 700, receivedValue: null }))
    .toEqual({ dispatchGap: 300, reconGap: null, mlotTotal: 300 })
  // dispatched 1000, client received 900 → 100 recon gap
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: 900 }))
    .toEqual({ dispatchGap: 0, reconGap: 100, mlotTotal: 100 })
  // GRN excess (received > dispatched) never credits
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: 1100 }))
    .toEqual({ dispatchGap: 0, reconGap: 0, mlotTotal: 0 })
})

test('writeCloseoutsForRun: one snapshot per member PO, frozen values, idempotent', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const draft = await PoDraft.create({
    orgId: ORG, poNumber: 'PO-A + PO-B', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'completed',
    sourcePos: [
      { poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-B', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] },
    ],
  })
  // PO-A fully dispatched (100 units), PO-B nothing dispatched.
  await Challan.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter',
    createdBy: 'seed', lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }],
  })
  await writeCloseoutsForRun(ORG, String(draft._id), 'all_dispatched', new Date('2026-07-03'))

  const a = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' }).lean()
  const b = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-B' }).lean()
  expect(a!.orderedValue).toBe(10500)        // 100 * 100 * 1.05
  expect(a!.dispatchedValue).toBe(10500)
  expect(a!.dispatchGap).toBe(0)
  expect(b!.orderedValue).toBe(5250)         // 50 * 100 * 1.05
  expect(b!.dispatchedValue).toBe(0)
  expect(b!.dispatchGap).toBe(5250)          // all of PO-B stranded
  // idempotent: re-run does not duplicate
  await writeCloseoutsForRun(ORG, String(draft._id), 'all_dispatched', new Date('2026-07-03'))
  expect(await PoCloseout.countDocuments({ orgId: ORG })).toBe(2)
})

import { dispatchedForPo } from './services/poCloseout'
import ProductionJob from './models/ProductionJob'

test('dispatchedForPo matches a legacy challan via job.challanId when poNumbers is empty', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const ch = await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: [], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
  await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-LEGACY', clientGstin: 'G1', status: 'dispatched', challanId: ch._id })
  const d = await dispatchedForPo(ORG, 'PO-LEGACY', 'G1')
  expect(d.value).toBe(10500)             // 100 * 100 * 1.05, found via job.challanId despite empty poNumbers
  expect(d.challanIds).toContain(String(ch._id))
})
