import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { collectReminderItems } from './services/receiptReminderSweep'

const ORG = 'po-no-grn-sweep-test'
const GSTIN = '29AAAAA0000A1Z5'
const JOB_ID = () => new mongoose.Types.ObjectId()

test('a shipped PO with no GRN is a po_no_grn item, aged from latest dispatch', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  const now = new Date('2026-07-10T06:00:00Z')
  // Two partial loads; latest is 3 days before `now`.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedBy: 'disp-user', dispatchedAt: new Date('2026-07-05'), lines: [{ jobId: JOB_ID(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedBy: 'disp-user', dispatchedAt: new Date('2026-07-07'), lines: [{ jobId: JOB_ID(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const items = await collectReminderItems(ORG, now)
  const it = items.find(i => i.source === 'po_no_grn')
  expect(it).toBeDefined()
  expect(it!.ageDays).toBe(3)                         // from 2026-07-07 (latest), IST whole days
  expect(it!.responsibleUids).toContain('disp-user')
  expect(it!.title).toContain('PO1')
})

test('a PO with a GRN uploaded is NOT nagged', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  // Challan already flipped to reconciled (as commitGrn does) → not in the dispatched set.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO2'], status: 'reconciled', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-01'), lines: [{ jobId: JOB_ID(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO2', clientGstin: GSTIN, status: 'reconciled', isTest: false, grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h', parsedLines: [] }] })
  const items = await collectReminderItems(ORG, new Date('2026-07-10T06:00:00Z'))
  expect(items.find(i => i.source === 'po_no_grn')).toBeUndefined()
})
