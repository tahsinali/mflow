import { test, expect, vi } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import GrnParseCache from './models/GrnParseCache'
import { pdfHash } from './services/poDedup'

// Parse is the only thing that would hit the network — stub it to canned output.
vi.mock('./services/grnParse', () => ({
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

test('grn-overview funnel + columns are GST-EXCLUSIVE and tie out (item 7)', async () => {
  await connectDB(); await seedPoA()
  // Store recon with a GST-INCLUSIVE received value (2100) to prove the view does NOT use it: it must
  // recompute ex-GST (20 × ₹100 = 2000) from the GRN's parsed lines priced at the PO unit price.
  await GrnReceipt.create({
    orgId: 'A', poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme', status: 'reconciled',
    grns: [{ uploadedAt: new Date(), uploadedBy: 's', fileHash: 'h1', parsedLines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }],
    reconciliation: { lines: [], totalInvoiced: 2100, totalReceivedValue: 2100, totalValueVariance: 0, hasDiscrepancy: false },
  })
  const res = await as(OP).get('/api/challans/grn-overview')
  expect(res.status).toBe(200)
  const row = res.body.rows.find((r: any) => r.poNumber === 'PO1')
  expect(row).toBeTruthy()
  // ex-GST throughout: 20 units × ₹100 = ₹2000 (NOT ₹2100 incl 5% GST) on both the column and the tile.
  expect(row.dispatchedValue).toBe(2000)
  expect(row.receivedValue).toBe(2000)
  expect(row.variance).toBe(0)
  expect(row.dispatched.value).toBe(2000)   // DISPATCHED tile ties to the column
  expect(row.demand.value).toBe(2000)       // DEMAND tile (PO order) also ex-GST
  expect(row.accepted.value).toBe(2000)     // GRN RECD tile == Received column
})

test('grn-overview recovers dispatch from an UNTAGGED challan via jobId (item 1)', async () => {
  await connectDB()
  const O = { roles: ['ops_manager'], orgId: 'C1' }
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
  expect(row.dispatchedValue).toBe(2000)   // ex-GST 20×100, recovered from the untagged challan
  expect(row.dispatched.value).toBe(2000)  // DISPATCHED tile recovers it too
})
