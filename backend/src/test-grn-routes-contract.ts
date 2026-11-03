import { test, expect, vi } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import Invoice from './models/Invoice'
import ImportedInvoice from './models/ImportedInvoice'
import GrnParseCache from './models/GrnParseCache'
import { pdfHash } from './services/poDedup'
import GrnDocument from './models/GrnDocument'
import * as grnParse from './services/grnParse'

// Parse is the only thing that would hit the network — stub it to canned output.
vi.mock('./services/grnParse', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./services/grnParse')>()),
  parseGrnPdf: vi.fn(async () => ({ poNumber: 'PO1', client: { name: null, gstin: null }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] })),
  normalizeParsedGrn: (x: any) => x,
}))

const OP = { roles: ['ops_manager'], orgId: 'A' }

async function seedPoA() {
  await Promise.all([PoDraft.deleteMany({ orgId: 'A' }), ProductionJob.deleteMany({ orgId: 'A' }), Challan.deleteMany({ orgId: 'A' }), GrnReceipt.deleteMany({ orgId: 'A' }), GrnParseCache.deleteMany({ orgId: 'A' })])
  await PoDraft.create({ orgId: 'A', poNumber: 'PO1', clientName: 'Acme', clientGstin: 'G1', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 20, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO1', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: 'G1', units: 20 }] })
  await Challan.create({ orgId: 'A', clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
}

test('resolve + commit require auth and a challan role', async () => {
  await connectDB()
  expectDenied(await anon().post('/api/grn/resolve').send({ files: [] }))
  expectDenied(await as({ roles: ['miller'], orgId: 'A' }).post('/api/grn/resolve').send({ files: [] }))
  expectDenied(await as({ roles: ['miller'], orgId: 'A' }).post('/api/grn/commit').send({ items: [] }))
})

test('resolve matches a PO and caches the parse; commit reconciles it', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  const resolve = await as(OP).post('/api/grn/resolve').send({ files: [{ fileName: 'g.pdf', fileUrl: 'https://firebasestorage.googleapis.com/v0/b/test/o/grn%2FA%2Fu%2F1-g.pdf?alt=media', dataBase64: b64 }] })
  expect(resolve.status).toBe(200)
  expect(resolve.body.results[0].resolution).toBe('matched')
  expect(resolve.body.results[0].matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
  // cache populated
  expect(await GrnParseCache.findOne({ orgId: 'A', fileHash: pdfHash(b64) })).toBeTruthy()

  const commit = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1' }] })
  expect(commit.status).toBe(200)
  expect(commit.body.results[0]).toMatchObject({ ok: true })
  const gr = await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1' }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(await GrnParseCache.findOne({ orgId: 'A', fileHash: pdfHash(b64) })).toBeNull()   // cache consumed
})

test('commit with an expired/absent cache entry returns parse_expired (no write)', async () => {
  await connectDB(); await seedPoA()
  const res = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: 'never-cached', poNumber: 'PO1', clientGstin: 'G1' }] })
  expect(res.status).toBe(200)
  expect(res.body.results[0]).toMatchObject({ ok: false, error: 'parse_expired' })
  expect(await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' })).toBeNull()
})

test('commit is org-scoped — a PO from org B cannot be targeted from org A', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  await as(OP).post('/api/grn/resolve').send({ files: [{ fileUrl: 'https://firebasestorage.googleapis.com/v0/b/test/o/grn%2FA%2Fu%2F1-g.pdf?alt=media', dataBase64: b64 }] })
  const res = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1', orgId: 'B' }] })
  // orgId in body is ignored; the write stays in org A.
  expect(res.body.results[0]).toMatchObject({ ok: true })
  expect(await GrnReceipt.findOne({ orgId: 'B' })).toBeNull()
})

test('grn-list surfaces the PO receipt; discrepancies lists discrepancy receipts', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  // fileUrl must carry this org's grn/ Storage prefix (routes/grn.ts's guard) — same fixture fix
  // task 8 applied to its own test (see task-8-report.md) rather than relaxing the route's guard.
  await as(OP).post('/api/grn/resolve').send({ files: [{ fileUrl: 'https://firebasestorage.googleapis.com/v0/b/test/o/grn%2FA%2Fu%2F2-g.pdf?alt=media', dataBase64: b64 }] })
  await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1' }] })  // full → reconciled

  const list = await as(OP).get('/api/challans/grn-list?q=PO1')
  expect(list.status).toBe(200)
  expect(list.body.rows.some((r: any) => r.poNumber === 'PO1' && r.grnCount === 1)).toBe(true)

  // Make it a discrepancy directly, then check the board.
  await GrnReceipt.updateOne({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1' }, { $set: { status: 'discrepancy' } })
  const disc = await as(OP).get('/api/challans/discrepancies')
  expect(disc.body.some((d: any) => d.poNumber === 'PO1')).toBe(true)
})

test('the old per-challan GRN upload route is gone', async () => {
  await connectDB(); await seedPoA()
  const ch = await Challan.findOne({ orgId: 'A', poNumbers: 'PO1' }).lean() as any
  const res = await as(OP).post(`/api/challans/${ch._id}/grn`).send({ dataBase64: 'x' })
  expect(res.status).toBe(404)
})

test('grn-overview recovers dispatch from an UNTAGGED challan via jobId (item 1)', async () => {
  await connectDB()
  // plant_manager, not ops_manager: ₹ figures on grn-overview are now redacted for everyone except
  // plant_manager (SO Dispatch money-visibility rule), and this test is checking a ₹ recovery bug fix.
  const O = { roles: ['plant_manager'], orgId: 'C1' }
  await Promise.all([PoDraft.deleteMany({ orgId: 'C1' }), ProductionJob.deleteMany({ orgId: 'C1' }), Challan.deleteMany({ orgId: 'C1' }), GrnReceipt.deleteMany({ orgId: 'C1' })])
  await PoDraft.create({ orgId: 'C1', poNumber: 'POX', clientName: 'Cli', clientGstin: 'GX', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'POX', clientGstin: 'GX', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: 'C1', product: 'X', productCategory: 'flour', qty: 20, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'POX', clientGstin: 'GX', status: 'dispatched' })
  // UNTAGGED challan (empty poNumbers) — before the fix this credited ₹0 to POX.
  await Challan.create({ orgId: 'C1', clientGstin: 'GX', clientName: 'Cli', poNumbers: [], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  const res = await as(O).get('/api/challans/grn-overview')
  expect(res.status).toBe(200)
  const row = res.body.rows.find((r: any) => r.poNumber === 'POX')
  expect(row).toBeTruthy()
  expect(row.dispatchedValue).toBe(2100)   // 20×100 incl 5% GST, recovered from the untagged challan
  expect(row.dispatched.value).toBe(2100)  // DISPATCHED tile recovers it too
})

test('billing-only commit: a GRN whose PO is not in MFlow is counted on B2B Billing, with no GrnReceipt', async () => {
  await connectDB(); await seedPoA(); await GrnDocument.deleteMany({ orgId: 'A' })
  vi.mocked(grnParse.parseGrnPdf).mockResolvedValueOnce({ poNumber: 'PO-MISSED', client: { name: 'Acme', gstin: '29AAPCM0407K1Z7' }, grnNumber: 'G-5', grnDate: '2026-09-04',
    lines: [{ clientSku: 'S1', receivedQty: 3, invoiceNo: 'MS/9', invoiceDate: '2026-09-03', unitRate: 100, gstRate: 5 }] })
  const b64 = 'JVBERi0xLjQK-billing-only'
  const resolve = await as(OP).post('/api/grn/resolve').send({ files: [{ fileName: 'g.pdf', dataBase64: b64 }] })
  expect(resolve.body.results[0].resolution).toBe('no_po')
  const fileHash = pdfHash(b64)

  const commit = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash, billingOnly: true, clientGstin: 'tampered' }] })
  expect(commit.body.results[0]).toMatchObject({ ok: true, billingOnly: true })
  expect(await GrnReceipt.countDocuments({ orgId: 'A' })).toBe(0)
  const d = await GrnDocument.findOne({ orgId: 'A', fileHash }).lean() as any
  expect(d).toMatchObject({ clientGstin: '29AAPCM0407K1Z7', poNumber: null, parsedPoNumber: 'PO-MISSED', grnNumber: 'G-5', uploadedBy: 'u-ops_manager' })
  expect(d.lines[0]).toMatchObject({ invoiceNo: 'MS/9', invoiceDate: '2026-09-03', value: 315 })
  expect(await GrnParseCache.countDocuments({ orgId: 'A', fileHash })).toBe(0)
  // Second commit of the same file: the cache is gone.
  expect((await as(OP).post('/api/grn/commit').send({ items: [{ fileHash, billingOnly: true }] })).body.results[0]).toMatchObject({ ok: false, error: 'parse_expired' })
})

test('grn-overview lists each PO\'s invoice numbers (MFlow, imported, external on the challan), for the search box', async () => {
  await connectDB()
  const O = { roles: ['ops_manager'], orgId: 'C2' }
  await Promise.all([PoDraft.deleteMany({ orgId: 'C2' }), Challan.deleteMany({ orgId: 'C2' }), Invoice.deleteMany({ orgId: 'C2' }), ImportedInvoice.deleteMany({ orgId: 'C2' })])
  await PoDraft.create({ orgId: 'C2', poNumber: 'POY', clientName: 'Cli', clientGstin: 'GY', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'POY', clientGstin: 'GY', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  await Challan.create({ orgId: 'C2', clientGstin: 'GY', clientName: 'Cli', poNumbers: ['POY'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'),
    externalInvoiceNo: 'EXT-77', lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await Invoice.collection.insertOne({ orgId: 'C2', invoiceNo: 'MS000123', poNumber: 'POY', clientGstin: 'GY' })
  await ImportedInvoice.collection.insertOne({ orgId: 'C2', invoiceNo: 'MS1233_F', poNumber: 'POY', clientGstin: 'GY' })
  await Invoice.collection.insertOne({ orgId: 'C2', invoiceNo: 'MS000999', poNumber: 'POY', clientGstin: 'OTHER' })   // same PO number, another client
  const row = (await as(O).get('/api/challans/grn-overview')).body.rows.find((r: any) => r.poNumber === 'POY')
  expect(row.invoiceNos).toEqual(['EXT-77', 'MS000123', 'MS1233_F'])
})
