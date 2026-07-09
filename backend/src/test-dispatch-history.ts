import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { buildDispatchHistory } from './services/dispatchHistory'

const ORG = 'disp-hist-test'

test('buildDispatchHistory: one row per member PO, closed from snapshot, open derived', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // A run with two member POs: PO-CLOSED (has a snapshot) and PO-OPEN (no snapshot, one dispatched challan).
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-CLOSED + PO-OPEN', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [
      { poNumber: 'PO-CLOSED', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-OPEN', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 40, unitPrice: 100, gstRate: 5 }] },
    ] })
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-CLOSED', clientGstin: 'G1', clientName: 'Acme', closeReason: 'all_dispatched',
    closedAt: new Date('2026-07-04'), orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
    receivedValue: 10500, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [] })
  // PO-OPEN's job (partially dispatched: 20 of 40 units). The challan line references it by jobId.
  const jobOpen = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 40, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
    poNumber: 'PO-OPEN', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-OPEN', clientGstin: 'G1', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-OPEN'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: jobOpen._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const rows = await buildDispatchHistory(ORG)
  const byPo = Object.fromEntries(rows.map(r => [r.poNumber, r]))
  expect(rows.length).toBe(2)
  expect(byPo['PO-CLOSED'].status).toBe('closed')
  expect(byPo['PO-CLOSED'].mlotTotal).toBe(0)
  expect(byPo['PO-OPEN'].status).toBe('open')
  expect(byPo['PO-OPEN'].orderedValue).toBe(4200)      // 40*100*1.05
  expect(byPo['PO-OPEN'].dispatchedValue).toBe(2100)   // 20*100*1.05 dispatched so far
  expect(byPo['PO-OPEN'].mlotTotal).toBeNull()         // MLOT only for closed
})

test('buildDispatchHistory: rows are dated + filtered by the PO target date (not the dispatch date)', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // Open PO with target date 2026-12-31, but a challan actually dispatched on 2026-07-01.
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-FUTURE', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', dispatchTargetDate: new Date('2026-12-31'),
    sourcePos: [{ poNumber: 'PO-FUTURE', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-12-31'), createdBy: 'seed',
    poNumber: 'PO-FUTURE', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-FUTURE', clientGstin: 'G1', units: 100 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-FUTURE'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-01T10:00:00Z'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }] })

  // A window over the DISPATCH date but not the TARGET date now EXCLUDES the row (filter is by target date).
  const outOfWindow = await buildDispatchHistory(ORG, new Date('2026-06-15'), new Date('2026-07-06T23:59:59Z'))
  expect(outOfWindow.find(x => x.poNumber === 'PO-FUTURE')).toBeUndefined()

  // A window over the TARGET date includes it, dated by that target date.
  const inWindow = await buildDispatchHistory(ORG, new Date('2026-12-01'), new Date('2027-01-01'))
  const r = inWindow.find(x => x.poNumber === 'PO-FUTURE')
  expect(r).toBeDefined()
  expect(r!.dispatchTargetDate).toBe(new Date('2026-12-31').toISOString())
})

test('buildDispatchHistory: a closed PO with dispatched < ordered shows MLOT = the dispatch gap (no snapshot)', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-SHORT', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'completed', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO-SHORT', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
    poNumber: 'PO-SHORT', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-SHORT', clientGstin: 'G1', units: 100 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-SHORT'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 60, unitSellPrice: 100, gstRate: 5 }] })   // only 60 of 100 shipped
  const rows = await buildDispatchHistory(ORG)
  const r = rows.find(x => x.poNumber === 'PO-SHORT')!
  expect(r.status).toBe('closed')
  expect(r.orderedValue).toBe(10500)     // 100*100*1.05
  expect(r.dispatchedValue).toBe(6300)   // 60*100*1.05
  expect(r.mlotTotal).toBe(4200)         // 10500 - 6300 (dispatch gap; recon gap excluded)
})
