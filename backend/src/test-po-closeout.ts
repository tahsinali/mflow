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
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const draft = await PoDraft.create({
    orgId: ORG, poNumber: 'PO-A + PO-B', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'completed',
    sourcePos: [
      { poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-B', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] },
    ],
  })
  // PO-A fully dispatched (100 units), PO-B nothing dispatched. The job carries PO-A's allocation and the
  // challan line references it by jobId (how dispatch attribution works).
  const jobA = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-A', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
  await Challan.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter',
    createdBy: 'seed', lines: [{ jobId: jobA._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }],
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

test('dispatchedForPo matches a legacy challan via line.jobId when poNumbers is empty', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-LEGACY', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-LEGACY', clientGstin: 'G1', units: 100 }] })
  const ch = await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: [], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
  const d = await dispatchedForPo(ORG, 'PO-LEGACY', 'G1')
  expect(d.value).toBe(10500)             // 100 * 100 * 1.05, found via line.jobId despite empty poNumbers
  expect(d.challanIds).toContain(String(ch._id))
})

test('dispatchedForPo splits a shared/consolidated job by ordered share (no double-count)', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // One consolidated job serving PO-X (60) + PO-Y (40); a single legacy challan dispatched all 100 units.
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-X + PO-Y', clientGstin: 'G1', status: 'dispatched',
    sourceAllocations: [{ poNumber: 'PO-X', clientGstin: 'G1', units: 60 }, { poNumber: 'PO-Y', clientGstin: 'G1', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: [], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
  const x = await dispatchedForPo(ORG, 'PO-X', 'G1')
  const y = await dispatchedForPo(ORG, 'PO-Y', 'G1')
  expect(x.units).toBe(60)                // 100 * 0.6 — not the full 100
  expect(y.units).toBe(40)                // 100 * 0.4
  expect(x.value).toBe(6300)              // 60 * 100 * 1.05
  expect(y.value).toBe(4200)              // 40 * 100 * 1.05
})

test('dispatchedForPo credits a PO-tagged challan to its own PO (no re-dilution across the run)', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // Consolidated job serving PO-A (100) + PO-B (50). Each PO is dispatched on its OWN per-PO challan
  // (the rebuild's split model). PO-B is dispatched in full (50) BEFORE PO-A ships anything.
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 150, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-A + PO-B', clientGstin: 'G1', status: 'dispatched', packedUnits: 150,
    sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }, { poNumber: 'PO-B', clientGstin: 'G1', units: 50 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-B'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 50, unitSellPrice: 60, gstRate: 5 }] })
  const b = await dispatchedForPo(ORG, 'PO-B', 'G1')
  expect(b.units).toBe(50)                  // full 50 shipped to PO-B — NOT re-split down to 17
  expect(b.value).toBe(3150)                // 50 * 60 * 1.05
  const a = await dispatchedForPo(ORG, 'PO-A', 'G1')
  expect(a.units).toBe(0)                   // PO-A's own challan hasn't shipped; it gets none of PO-B's
})

import { allocateWhole } from './services/poCloseout'
test('allocateWhole: integer split, exact sum, no fractional SKU', () => {
  expect(allocateWhole(100, [60, 40])).toEqual([60, 40])          // clean
  expect(allocateWhole(91, [60, 40])).toEqual([55, 36])           // 54.6/36.4 -> +1 to larger frac; sums 91
  expect(allocateWhole(10, [1, 1, 1])).toEqual([4, 3, 3])         // 3.33 each -> 4/3/3; sums 10
  const a = allocateWhole(7, [3, 3, 1]); expect(a.reduce((s, n) => s + n, 0)).toBe(7); expect(a.every(Number.isInteger)).toBe(true)
})
