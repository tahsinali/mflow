import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Vendor from './models/Vendor'
import { as, expectDenied, makeMaterialPo, makeOrg } from './test/http'

// GET /api/purchasing/pos — cross-kind purchasing overview. Verifies role gating, the type + date-range
// + vendor filters, strict window (open POs are NOT unioned in), and the summary money math.

let orgId: string
let acme: string  // Vendor _id (string)
let globex: string

const mkLine = (qtyOrdered: number, cost: number, gstRate = 0, qtyReceived = 0) =>
  ({ materialId: new mongoose.Types.ObjectId(), qtyOrdered, estUnitCost: cost, qtyReceived, gstRate })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  acme = String((await Vendor.create({ orgId, name: 'Acme Supplies', createdBy: 'seed' }))._id)
  globex = String((await Vendor.create({ orgId, name: 'Globex Traders', createdBy: 'seed' }))._id)
})

async function seed() {
  // raw / Acme: 100 @ ₹50 = 5000 subtotal, 5% GST = 250 → 5250 total; 40 received
  await makeMaterialPo(orgId, { vendorId: acme, kind: 'raw', status: 'partially_received', createdAt: new Date('2026-07-10'), lines: [mkLine(100, 50, 5, 40)] })
  // intermediate / Globex: 20 @ ₹200 = 4000 subtotal, 18% GST = 720 → 4720 total
  await makeMaterialPo(orgId, { vendorId: globex, kind: 'intermediate', status: 'approved', createdAt: new Date('2026-07-12'), lines: [mkLine(20, 200, 18)] })
  // packing / Acme: 1000 @ ₹2 = 2000 subtotal, no gst → 2000; fully received
  await makeMaterialPo(orgId, { vendorId: acme, kind: 'packing', status: 'received', createdAt: new Date('2026-07-14'), lines: [mkLine(1000, 2, 0, 1000)] })
  // an old raw PO outside a July window — must be excluded by a July date filter
  await makeMaterialPo(orgId, { vendorId: globex, kind: 'raw', status: 'draft', createdAt: new Date('2026-05-01'), lines: [mkLine(10, 10)] })
}

const mgr = () => as({ roles: ['plant_manager'], orgId })

test('purchasing overview is gated to PO roles (packer denied)', async () => {
  await seed()
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/purchasing/pos'))
})

test('all-types report sums every kind and computes tax-inclusive totals', async () => {
  await seed()
  const res = await mgr().get('/api/purchasing/pos') // no date filter → all time
  expect(res.status).toBe(200)
  expect(res.body.summary.count).toBe(4)
  // subtotal = 5000 + 4000 + 2000 + 100 = 11100; tax = 250 + 720 = 970; total = 12070
  expect(res.body.summary.subtotal).toBe(11100)
  expect(res.body.summary.tax).toBe(970)
  expect(res.body.summary.total).toBe(12070)
  // received ex-tax = 40*50 + 1000*2 = 4000
  expect(res.body.summary.receivedSubtotal).toBe(4000)
  // open = partially_received + approved + draft = 3 (received is closed-out)
  expect(res.body.summary.openCount).toBe(3)
  const raw = res.body.summary.byKind.find((k: { kind: string }) => k.kind === 'raw')
  expect(raw.count).toBe(2)
})

test('kind filter narrows to one type', async () => {
  await seed()
  const res = await mgr().get('/api/purchasing/pos?kind=intermediate')
  expect(res.status).toBe(200)
  expect(res.body.rows).toHaveLength(1)
  expect(res.body.rows[0].kind).toBe('intermediate')
  expect(res.body.rows[0].total).toBe(4720)
})

test('date window is strict — an out-of-range open PO is NOT unioned back in', async () => {
  await seed()
  // July 2026 window excludes the May draft even though it is still "open"
  const res = await mgr().get('/api/purchasing/pos?from=2026-07-01T00:00:00.000Z&to=2026-07-31T23:59:59.000Z')
  expect(res.status).toBe(200)
  expect(res.body.summary.count).toBe(3)
  expect(res.body.rows.every((r: { createdAt: string }) => new Date(r.createdAt) >= new Date('2026-07-01'))).toBe(true)
})

test('vendor filter narrows rows + summary, but keeps the full vendor dropdown', async () => {
  await seed()
  const res = await mgr().get(`/api/purchasing/pos?vendorId=${acme}`) // all-time
  expect(res.status).toBe(200)
  // Acme has the raw (5250) + packing (2000) POs only
  expect(res.body.summary.count).toBe(2)
  expect(res.body.summary.total).toBe(7250)
  expect(res.body.rows.every((r: { vendorName: string }) => r.vendorName === 'Acme Supplies')).toBe(true)
  // dropdown options are computed BEFORE the vendor filter → both vendors still offered
  expect(res.body.vendors.map((v: { name: string }) => v.name).sort()).toEqual(['Acme Supplies', 'Globex Traders'])
  expect(res.body.vendorId).toBe(acme)
})

test('report surfaces receipt-photo attachments per PO, newest first', async () => {
  await makeMaterialPo(orgId, { vendorId: acme, kind: 'packing', status: 'received', createdAt: new Date('2026-07-14'),
    lines: [mkLine(100, 2, 0, 100)],
    receipts: [
      { photoUrl: 'https://storage.googleapis.com/receipt-a.jpg', receivedByName: 'Sonu', receivedAt: new Date('2026-07-14T05:00:00Z') },
      { photoUrl: 'https://storage.googleapis.com/receipt-b.jpg', receivedByName: 'Sonu', receivedAt: new Date('2026-07-15T05:00:00Z') },
    ] })
  await makeMaterialPo(orgId, { vendorId: globex, kind: 'raw', status: 'draft', createdAt: new Date('2026-07-12'), lines: [mkLine(10, 10)] })

  const res = await mgr().get('/api/purchasing/pos')
  expect(res.status).toBe(200)
  const withPhotos = res.body.rows.find((r: { receipts: unknown[] }) => (r.receipts?.length ?? 0) > 0)
  expect(withPhotos.receipts).toHaveLength(2)
  // newest receipt first
  expect(withPhotos.receipts[0].photoUrl).toBe('https://storage.googleapis.com/receipt-b.jpg')
  expect(withPhotos.receipts[0].receivedByName).toBe('Sonu')
  // a PO with no receive event carries an empty receipts array (never undefined)
  const noPhotos = res.body.rows.find((r: { kind: string }) => r.kind === 'raw')
  expect(noPhotos.receipts).toEqual([])
})

test('tenant isolation — another org sees nothing', async () => {
  await seed()
  const other = await makeOrg()
  const res = await as({ roles: ['plant_manager'], orgId: other }).get('/api/purchasing/pos')
  expect(res.status).toBe(200)
  expect(res.body.summary.count).toBe(0)
})
