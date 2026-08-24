import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import GrnReceipt from './models/GrnReceipt'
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

test('buildDispatchHistory: an empty manual-create draft (no poNumber yet) is skipped, not a crash', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // Reproduces routes/po.ts POST /manual: an abandoned from-scratch draft with no poNumber on the
  // draft OR its single empty sourcePos member. Org-wide queries (dispatch history, GRN matching)
  // must tolerate this sitting alongside real POs rather than throwing on the undefined poNumber.
  await PoDraft.create({ orgId: ORG, source: 'manual', status: 'review', clientName: '', clientGstin: 'G1',
    sourcePos: [{ clientGstin: 'G1', lines: [] }], lines: [], createdBy: 'seed' })
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-REAL', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: 'PO-REAL', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })

  const rows = await buildDispatchHistory(ORG)
  expect(rows.map(r => r.poNumber)).toEqual(['PO-REAL'])
})

test('buildDispatchHistory: filtered + dated by ACTUAL dispatch date, not the PO target date', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  // Future-dated PO (target 2026-12-31) actually dispatched on 2026-07-01 — the future-PO + partial-load case.
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-FUTURE', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', dispatchTargetDate: new Date('2026-12-31'),
    sourcePos: [{ poNumber: 'PO-FUTURE', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-12-31'), createdBy: 'seed',
    poNumber: 'PO-FUTURE', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-FUTURE', clientGstin: 'G1', units: 100 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-FUTURE'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-01T10:00:00Z'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }] })

  // A window over the DISPATCH date now INCLUDES the row, dated by the dispatch date; target is a separate field.
  const inDispatch = await buildDispatchHistory(ORG, new Date('2026-06-15'), new Date('2026-07-06T23:59:59Z'))
  const r = inDispatch.find(x => x.poNumber === 'PO-FUTURE')
  expect(r).toBeDefined()
  expect(r!.dispatchedAt).toBe(new Date('2026-07-01T10:00:00Z').toISOString())
  expect(r!.dispatchTargetDate).toBe(new Date('2026-12-31').toISOString())

  // A window over the TARGET date but NOT the dispatch date now EXCLUDES it.
  const outTarget = await buildDispatchHistory(ORG, new Date('2026-12-01'), new Date('2027-01-01'))
  expect(outTarget.find(x => x.poNumber === 'PO-FUTURE')).toBeUndefined()
})

test('buildDispatchHistory: multiple partial loads — a day filter shows the load shipped that day', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-MULTI', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', dispatchTargetDate: new Date('2026-12-31'),
    sourcePos: [{ poNumber: 'PO-MULTI', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-12-31'), createdBy: 'seed',
    poNumber: 'PO-MULTI', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-MULTI', clientGstin: 'G1', units: 100 }] })
  // Two partial loads on different days.
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-MULTI'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-01T09:00:00Z'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-MULTI'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-05T09:00:00Z'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5 }] })

  // Filtering to Jul 1 shows the PO dated Jul 1 (even though it also shipped Jul 5).
  const day1 = await buildDispatchHistory(ORG, new Date('2026-07-01T00:00:00Z'), new Date('2026-07-01T23:59:59Z'))
  expect(day1.find(x => x.poNumber === 'PO-MULTI')?.dispatchedAt).toBe(new Date('2026-07-01T09:00:00Z').toISOString())
  // Filtering to Jul 5 shows it dated Jul 5.
  const day5 = await buildDispatchHistory(ORG, new Date('2026-07-05T00:00:00Z'), new Date('2026-07-05T23:59:59Z'))
  expect(day5.find(x => x.poNumber === 'PO-MULTI')?.dispatchedAt).toBe(new Date('2026-07-05T09:00:00Z').toISOString())
  // Filtering to Jul 3 (no load) excludes it.
  const day3 = await buildDispatchHistory(ORG, new Date('2026-07-03T00:00:00Z'), new Date('2026-07-03T23:59:59Z'))
  expect(day3.find(x => x.poNumber === 'PO-MULTI')).toBeUndefined()

  // Unwindowed, the row exposes EVERY IST day it shipped on — the frontend's day filter matches any of them.
  const all = await buildDispatchHistory(ORG)
  expect(all.find(x => x.poNumber === 'PO-MULTI')?.dispatchDays).toEqual(['2026-07-01', '2026-07-05'])
  // dispatchedValue is ALWAYS the PO's lifetime total (30+40 units * 100 * 1.05) — windowed or not. A
  // period filter must never make "Dispatched" disagree with "Ordered" on the same row (that would make a
  // fully-shipped PO look partially delivered just because part of it shipped outside the window).
  expect(all.find(x => x.poNumber === 'PO-MULTI')?.dispatchedValue).toBe(7350)
  expect(day5.find(x => x.poNumber === 'PO-MULTI')?.dispatchedValue).toBe(7350)
  expect(day1.find(x => x.poNumber === 'PO-MULTI')?.dispatchedValue).toBe(7350)
  // dispatchedInWindow is the ONE period-scoped figure — null unwindowed, the in-window slice when windowed.
  expect(all.find(x => x.poNumber === 'PO-MULTI')?.dispatchedInWindow).toBeNull()
  expect(day5.find(x => x.poNumber === 'PO-MULTI')?.dispatchedInWindow).toBe(4200)   // 40*100*1.05
  expect(day1.find(x => x.poNumber === 'PO-MULTI')?.dispatchedInWindow).toBe(3150)  // 30*100*1.05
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

test('buildDispatchHistory: an OPEN PO with a GRN shows a PROVISIONAL recon-gap MLOT (dispatch gap excluded)', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-OPEN-GRN', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO-OPEN-GRN', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 40, unitPrice: 100, gstRate: 5 }] }] })   // ordered 4200
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 40, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
    poNumber: 'PO-OPEN-GRN', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-OPEN-GRN', clientGstin: 'G1', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-OPEN-GRN'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })   // dispatched 2100
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-OPEN-GRN', clientGstin: 'G1',
    grns: [{ uploadedAt: new Date('2026-07-05'), uploadedBy: 'seed', fileHash: 'h1' }],
    reconciliation: { totalReceivedValue: 1800 } })   // received 1800 → recon gap 300
  const rows = await buildDispatchHistory(ORG)
  const r = rows.find(x => x.poNumber === 'PO-OPEN-GRN')!
  expect(r.status).toBe('open')
  expect(r.dispatchedValue).toBe(2100)
  expect(r.grnUploaded).toBe(true)
  expect(r.mlotProvisional).toBe(true)
  expect(r.mlotTotal).toBe(300)          // recon gap only (2100-1800); dispatch gap (4200-2100) excluded
})
