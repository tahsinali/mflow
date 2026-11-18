import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import AccountEntry from './models/AccountEntry'
import GrnReceipt from './models/GrnReceipt'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoCloseout from './models/PoCloseout'
import { shippedCheck } from './services/cancelShipped'
import { closePos } from './services/openPoBook'
import { dispatchOrders } from './services/plannerDispatch'
import { aggregatorPos } from './services/poAggregator'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { syncChallanStock } from './services/dispatchBackflush'
import { Types } from 'mongoose'

const G = '29ABCDE1234F1Z5'
const NOW = new Date('2026-11-18T06:00:00Z')

async function setup(ORG: string, po: string, opts: { invoiceDate?: string } = {}) {
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: G, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: G, status: 'review', createdBy: 's', poNumber: po,
    dispatchTargetDate: new Date('2026-11-19T07:30:00Z'), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 1000 }],
    sourcePos: [{ poNumber: po, clientGstin: G, lines: [{ clientSku: 'A', qty: 100 }] }] })
  const c = await Challan.create({ orgId: ORG, clientGstin: G, poNumbers: [po], status: 'dispatched', createdBy: 's', invoiceNo: `MS-${po}`,
    dispatchedAt: new Date('2026-11-10T09:00:00Z'), lines: [{ clientSku: 'A', dispatchedUnits: 30 }] } as any)
  await Invoice.create({ orgId: ORG, invoiceNo: `MS-${po}`, invoiceDate: new Date(`${opts.invoiceDate ?? '2026-11-10'}T09:00:00Z`), challanId: c._id, poNumber: po, clientGstin: G, issuedBy: 's' })
  await AccountEntry.create({ orgId: ORG, type: 'receivable', status: 'open', amount: 100, source: { kind: 'challan', id: c._id } } as any)
  return c
}

test('shippedCheck: what went out, and delete allowed only while safe (no GRN, unpaid, this month)', async () => {
  await connectDB()
  await setup('cs-ok', 'P1')
  const ok = await shippedCheck('cs-ok', 'P1', G, 'Asia/Kolkata', NOW)
  expect([ok.shippedUnits, ok.deleteAllowed, ok.blocker, ok.dispatches.map(d => [d.invoiceNo, d.units])]).toEqual([30, true, null, [['MS-P1', 30]]])

  await setup('cs-prev', 'P2', { invoiceDate: '2026-10-28' })
  expect((await shippedCheck('cs-prev', 'P2', G, 'Asia/Kolkata', NOW)).blocker).toEqual({ code: 'previous_month', invoiceNo: 'MS-P2', date: '2026-10-28' })

  const c3 = await setup('cs-paid', 'P3')
  await AccountEntry.updateOne({ orgId: 'cs-paid', 'source.id': c3._id }, { $set: { status: 'settled' } })
  expect((await shippedCheck('cs-paid', 'P3', G, 'Asia/Kolkata', NOW)).blocker).toEqual({ code: 'payment_recorded', invoiceNo: 'MS-P3' })

  await setup('cs-grn', 'P4')
  await GrnReceipt.create({ orgId: 'cs-grn', poNumber: 'P4', clientGstin: G, uploadedAt: NOW, uploadedBy: 'u', fileHash: 'h', lines: [] } as any)
  expect((await shippedCheck('cs-grn', 'P4', G, 'Asia/Kolkata', NOW)).blocker).toEqual({ code: 'grn_received' })
})

test('cancel with shipments: stops for a choice; keep closes it and the PO then counts only what shipped', async () => {
  await connectDB()
  const ORG = 'cs-keep'
  await setup(ORG, 'K1')
  const first = await closePos(ORG, 'u', [{ poNumber: 'K1', clientGstin: G }], 'Client cancelled', NOW)
  expect(first.closed).toEqual([])
  expect(first.skipped.map(s => s.reason)).toEqual(['has_shipments'])
  expect(await PoCloseout.countDocuments({ orgId: ORG })).toBe(0)

  const keep = await closePos(ORG, 'u', [{ poNumber: 'K1', clientGstin: G }], 'Client cancelled', NOW, { shipped: 'keep' })
  expect(keep.closed).toEqual(['K1'])
  // Dispatch tab (window covering its day): ordered = the 30 shipped, owes nothing.
  const o = (await dispatchOrders(ORG, '2026-11-15', NOW, 7, true))[0].orders[0]
  expect([o.ordered, o.shipped, o.owed]).toEqual([30, 30, 0])
  // Aggregator: shown, not voided, counts the 30 shipped (30 kg), not the 100 ordered.
  const m = (await aggregatorPos(ORG, 'Asia/Kolkata', '2026-11-19', '2026-11-19'))[0].members[0]
  expect([m.voided, m.counted, m.countedKg, m.ordered]).toEqual([false, 30, 30, 100])
})

test('cancel with nothing shipped: closes straight away and the PO is never an order', async () => {
  await connectDB()
  const ORG = 'cs-none'
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: G, clientSku: 'A', ourSku: 'MS-A', productLabel: 'A 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: G, status: 'review', createdBy: 's', poNumber: 'N1',
    dispatchTargetDate: new Date('2026-11-19T07:30:00Z'), lines: [{ clientSku: 'A', qty: 100, packSizeGrams: 1000 }] })
  expect((await closePos(ORG, 'u', [{ poNumber: 'N1', clientGstin: G }], 'Client cancelled', NOW)).closed).toEqual(['N1'])
  expect(await dispatchOrders(ORG, '2026-11-15', NOW, 7, true)).toEqual([])
  expect((await aggregatorPos(ORG, 'Asia/Kolkata', '2026-11-19', '2026-11-19'))[0].members[0].voided).toBe(true)
})

test('delete all shipped: dispatch + invoice voided (number kept), stock back, receivable cancelled, PO counts nothing', async () => {
  await connectDB()
  const ORG = 'cs-del'
  const pouch = new Types.ObjectId()
  await MaterialBom.create({ orgId: ORG, productSku: 'A', lines: [{ materialId: pouch, qty: 1 }], updatedBy: 's' } as any)
  const c = await setup(ORG, 'D1')
  await syncChallanStock(ORG, c._id)
  const net = async () => (await MaterialLedger.find({ orgId: ORG, materialId: pouch }).lean()).reduce((a, r: any) => a + r.delta, 0)
  expect(await net()).toBe(-30)

  const r = await closePos(ORG, 'u', [{ poNumber: 'D1', clientGstin: G }], 'Client cancelled', NOW, { shipped: 'delete' })
  expect([r.closed, r.skipped]).toEqual([['D1'], []])
  expect(((await Challan.findById(c._id).lean()) as any).status).toBe('void')
  expect(((await Invoice.findOne({ orgId: ORG, invoiceNo: 'MS-D1' }).lean()) as any).voidedAt).toBeTruthy()
  expect(((await AccountEntry.findOne({ orgId: ORG, 'source.id': c._id }).lean()) as any).status).toBe('cancelled')
  expect(await net()).toBe(0)
  expect(await PoCloseout.countDocuments({ orgId: ORG, poNumber: 'D1' })).toBe(1)
  // Never an order now: off the Dispatch tab, crossed out on the aggregator.
  expect(await dispatchOrders(ORG, '2026-11-15', NOW, 7, true)).toEqual([])
  expect((await aggregatorPos(ORG, 'Asia/Kolkata', '2026-11-19', '2026-11-19'))[0].members[0].voided).toBe(true)
  // A re-sync of the void challan adds nothing.
  await syncChallanStock(ORG, c._id)
  expect(await net()).toBe(0)
})

test('delete refused when no longer safe: nothing voided, PO left open', async () => {
  await connectDB()
  const ORG = 'cs-del-no'
  const c = await setup(ORG, 'D2', { invoiceDate: '2026-10-28' })
  const r = await closePos(ORG, 'u', [{ poNumber: 'D2', clientGstin: G }], 'Duplicate / entered by mistake', NOW, { shipped: 'delete' })
  expect([r.closed, r.skipped.map(s => s.reason)]).toEqual([[], ['delete_not_allowed']])
  expect(((await Challan.findById(c._id).lean()) as any).status).toBe('dispatched')
  expect(await PoCloseout.countDocuments({ orgId: ORG })).toBe(0)
})
