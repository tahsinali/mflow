import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Vendor from './models/Vendor'
import ClientTerms from './models/ClientTerms'
import AccountEntry from './models/AccountEntry'
import {
  upsertPayableCommittedForPo, markPayableDueForPo, cancelEntryForSource,
  upsertReceivableForChallan, settleEntry, unsettleEntry,
} from './services/accountEntries'
import { makeOrg } from './test/http'

// Ledger generation lifecycle (the hook payloads), exercised at the service level.

let orgId: string
let vendorId: mongoose.Types.ObjectId
beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, { company: { gstin: '29ORGGST0001Z1' }, settings: { defaultPayableTermsDays: 15, defaultReceivableTermsDays: 7 } })
  vendorId = (await Vendor.create({ orgId, name: 'Rainier', gstin: '29VENDGST0001Z1', paymentTermsDays: 30, createdBy: 'seed' }))._id as any
})

const po = (overrides: Record<string, unknown> = {}) => ({
  _id: new mongoose.Types.ObjectId(), vendorId, poNumber: 'RM-1',
  // qtyReceived == qtyOrdered: a fully-received PO. markPayableDueForPo bills the RECEIVED qty.
  lines: [{ materialId: new mongoose.Types.ObjectId(), qtyOrdered: 100, qtyReceived: 100, estUnitCost: 20, unitCost: 22, gstRate: 5 }],
  ...overrides,
})

test('PO approve → committed payable (amount from estimate, no due date, vendor-specific terms)', async () => {
  const p = po({ lines: [{ materialId: new mongoose.Types.ObjectId(), qtyOrdered: 100, estUnitCost: 20, gstRate: 5 }] })
  await upsertPayableCommittedForPo(orgId, p)
  const e = await AccountEntry.findOne({ orgId, 'source.id': p._id })
  expect(e!.get('type')).toBe('payable')
  expect(e!.get('status')).toBe('committed')
  expect(e!.get('dueDate')).toBeFalsy()
  expect(e!.get('termsDays')).toBe(30)
  expect(e!.get('amount')).toBeCloseTo(2100, 1) // 100 × 20 × 1.05
})

test('PO fully received → payable flips to open, actual cost, due = receipt + vendor terms', async () => {
  const p = po()
  await upsertPayableCommittedForPo(orgId, p)
  await markPayableDueForPo(orgId, { ...p, receivedAt: new Date('2026-07-01T00:00:00Z') })
  const e = await AccountEntry.findOne({ orgId, 'source.id': p._id })
  expect(e!.get('status')).toBe('open')
  expect(e!.get('amount')).toBeCloseTo(2310, 1) // actual unitCost 22 → 100 × 22 × 1.05
  expect(new Date(e!.get('dueDate') as Date).toISOString()).toBe('2026-07-31T00:00:00.000Z') // +30d
})

test('short-closed PO → payable billed at what was RECEIVED, not ordered', async () => {
  // Ordered 100 but only 40 received (a short-close). Payable must reflect the 40 that arrived.
  const p = po({ lines: [{ materialId: new mongoose.Types.ObjectId(), qtyOrdered: 100, qtyReceived: 40, estUnitCost: 20, unitCost: 22, gstRate: 5 }] })
  await upsertPayableCommittedForPo(orgId, p)
  await markPayableDueForPo(orgId, { ...p, receivedAt: new Date('2026-07-01T00:00:00Z') })
  const e = await AccountEntry.findOne({ orgId, 'source.id': p._id })
  expect(e!.get('status')).toBe('open')
  expect(e!.get('amount')).toBeCloseTo(924, 1) // 40 × 22 × 1.05, NOT the full 100 ordered
})

test('cancel + settle/unsettle lifecycle', async () => {
  const p = po()
  await upsertPayableCommittedForPo(orgId, p)
  const e = await AccountEntry.findOne({ orgId, 'source.id': p._id })
  const res = { locals: { orgId, uid: 'u1', displayName: 'PM' } } as any

  expect(await settleEntry(res, String(e!._id))).toBe(true)
  expect((await AccountEntry.findById(e!._id))!.get('status')).toBe('settled')
  expect(await unsettleEntry(res, String(e!._id))).toBe(true)
  expect((await AccountEntry.findById(e!._id))!.get('status')).toBe('committed') // no dueDate → committed

  await cancelEntryForSource(orgId, 'material_po', p._id)
  expect((await AccountEntry.findById(e!._id))!.get('status')).toBe('cancelled')
})

test('challan dispatch → open receivable, due = dispatch + client-specific terms', async () => {
  await ClientTerms.create({ orgId, clientGstin: '29CLIENT0001Z1', paymentTermsDays: 45, createdBy: 'seed' })
  const challan = {
    _id: new mongoose.Types.ObjectId(), clientGstin: '29CLIENT0001Z1', clientName: 'Acme', challanNo: 'CH-1',
    gstMode: 'intra' as const, dispatchedAt: new Date('2026-07-01T00:00:00Z'),
    lines: [{ clientSku: 'X', dispatchedUnits: 10, unitSellPrice: 50, gstRate: 5 }],
  }
  await upsertReceivableForChallan(orgId, challan)
  const e = await AccountEntry.findOne({ orgId, 'source.id': challan._id })
  expect(e!.get('type')).toBe('receivable')
  expect(e!.get('status')).toBe('open')
  expect(e!.get('termsDays')).toBe(45)
  expect(new Date(e!.get('dueDate') as Date).toISOString()).toBe('2026-08-15T00:00:00.000Z') // +45d
  expect(e!.get('amount')).toBeCloseTo(525, 1) // 10 × 50 × 1.05
})
