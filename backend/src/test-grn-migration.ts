import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { migrateGrnToPo } from './migrate-grn-to-po'

const ORG = 'grn-migration-test'
const GSTIN = '29AAAAA0000A1Z5'

test('folds challan grns into a per-PO receipt; idempotent', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'reconciled', gstMode: 'inter', createdBy: 's', isTest: true,
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }],
    grns: [{ uploadedAt: new Date('2026-07-01'), fileHash: 'legacy1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] }] })

  const r1 = await migrateGrnToPo(ORG)
  expect(r1.grnsMigrated).toBe(1)
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.grns.length).toBe(1)
  expect(gr.grns[0].fileHash).toBe('legacy1')
  expect(gr.grns[0].fileUrl).toBeNull()          // legacy entries have no archived PDF
  expect(gr.isTest).toBe(true)
  expect(gr.status).toBe('reconciled')

  const r2 = await migrateGrnToPo(ORG)            // re-run
  expect(r2.grnsMigrated).toBe(0)                 // nothing new
  const gr2 = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr2.grns.length).toBe(1)                 // no duplication
})

test('migrateGrnToPo: attributes a GRN to its own poNumber on a multi-PO challan', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1', 'PO2'], status: 'reconciled', gstMode: 'inter', createdBy: 's', isTest: true,
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }],
    grns: [{ uploadedAt: new Date(), fileHash: 'mp1', poNumber: 'PO2', parsedLines: [{ clientSku: 'S1', receivedQty: 10 }] }] })

  await migrateGrnToPo(ORG)

  const grPo2 = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO2', clientGstin: GSTIN }).lean() as any
  expect(grPo2).toBeTruthy()
  expect(grPo2.grns[0].fileHash).toBe('mp1')

  const grPo1 = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean()
  expect(grPo1).toBeNull()
})
