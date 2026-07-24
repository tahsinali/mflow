import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import GrnReceipt from './models/GrnReceipt'
import AccountEntry from './models/AccountEntry'
import { reconcileReceivableCreditForPo } from './services/accountEntries'

// Option A: a closed PO whose client GRN acknowledges LESS than was dispatched books a single negative
// receivable (credit note) = the recon gap, so net AR drops to the received value. See accountEntries.ts.
const ORG = 'ar-grn-credit-test'

// One PO, one dispatched challan (20 units × ₹100 + 5% GST = ₹2,100). `closed` writes the PoCloseout
// snapshot (isPoClosed), `received` writes a GRN with that acknowledged value.
async function setup({ closed, received }: { closed: boolean; received: number | null }) {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG }), AccountEntry.deleteMany({ orgId: ORG }),
  ])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 40, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
    poNumber: 'PO1', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: 'G1', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  if (closed) await PoCloseout.create({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(),
    orderedUnits: 40, orderedValue: 4200, dispatchedUnits: 20, dispatchedValue: 2100, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  if (received != null) await GrnReceipt.create({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1',
    grns: [{ uploadedAt: new Date(), uploadedBy: 'seed', fileHash: `h${received}` }], reconciliation: { totalReceivedValue: received } })
}
const credit = () => AccountEntry.findOne({ orgId: ORG, 'source.kind': 'grn_credit' }).lean() as any

test('closed PO + short GRN → negative credit = recon gap', async () => {
  await connectDB(); await setup({ closed: true, received: 1800 })
  await reconcileReceivableCreditForPo(ORG, 'PO1', 'G1')
  const c = await credit()
  expect(c).toBeTruthy()
  expect(c.amount).toBe(-300)          // 2100 dispatched − 1800 received
  expect(c.type).toBe('receivable')
  expect(c.status).toBe('open')
  expect(c.dueDate == null).toBe(true) // no due date → nets AR, never nudged/dunned
})

test('open PO (not closed) → no live credit even with a GRN', async () => {
  await connectDB(); await setup({ closed: false, received: 1800 })
  await reconcileReceivableCreditForPo(ORG, 'PO1', 'G1')
  const c = await credit()
  expect(c == null || c.status === 'cancelled').toBe(true)
})

test('excess receipt (received ≥ dispatched) → no credit', async () => {
  await connectDB(); await setup({ closed: true, received: 5000 })
  await reconcileReceivableCreditForPo(ORG, 'PO1', 'G1')
  const c = await credit()
  expect(c == null || c.status === 'cancelled').toBe(true)
})

test('GRN revised up to full receipt → existing credit cancelled', async () => {
  await connectDB(); await setup({ closed: true, received: 1800 })
  await reconcileReceivableCreditForPo(ORG, 'PO1', 'G1')
  expect((await credit()).amount).toBe(-300)
  await GrnReceipt.updateOne({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1' }, { $set: { 'reconciliation.totalReceivedValue': 2100 } })
  await reconcileReceivableCreditForPo(ORG, 'PO1', 'G1')
  const c = await credit()
  expect(c.status).toBe('cancelled')
  expect(c.amount).toBe(0)
})
