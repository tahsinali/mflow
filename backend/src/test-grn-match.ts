import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import GrnReceipt from './models/GrnReceipt'
import { resolveGrnToPo } from './services/grnMatch'

const ORG = 'grn-match-test'

async function reset() {
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
}

async function seedPo(poNumber: string, gstin: string, clientName: string) {
  await PoDraft.create({ orgId: ORG, poNumber, clientName, clientGstin: gstin, createdBy: 's', status: 'created',
    dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber, clientGstin: gstin, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 10, deliveryDeadline: new Date('2026-07-04'),
    createdBy: 's', poNumber, clientGstin: gstin, status: 'dispatched', sourceAllocations: [{ poNumber, clientGstin: gstin, units: 10 }] })
  await Challan.create({ orgId: ORG, clientGstin: gstin, clientName, poNumbers: [poNumber], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
}

test('unique PO → matched', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  const r = await resolveGrnToPo(ORG, { poNumber: 'po1', client: { name: null, gstin: null }, lines: [] }, 'h1', 'url1')
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
})

test('no PO parsed → no_po; unknown PO → no_po', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  expect((await resolveGrnToPo(ORG, { poNumber: null, client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
  expect((await resolveGrnToPo(ORG, { poNumber: 'NOPE', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
})

test('same PO number, two clients → ambiguous unless client narrows it', async () => {
  await connectDB(); await reset(); await seedPo('DUP', 'G1', 'Acme'); await seedPo('DUP', 'G2', 'Beta')
  const amb = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)
  expect(amb.resolution).toBe('ambiguous')
  expect(amb.candidatePos?.length).toBe(2)
  const narrowed = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: 'G2' }, lines: [] }, 'h', undefined)
  expect(narrowed.resolution).toBe('matched')
  expect(narrowed.matchedPo?.clientGstin).toBe('G2')
})

test('already-uploaded file hash → duplicate', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'dup', parsedLines: [] }] })
  const r = await resolveGrnToPo(ORG, { poNumber: 'PO1', client: { name: null, gstin: null }, lines: [] }, 'dup', undefined)
  expect(r.resolution).toBe('duplicate')
})
