// backend/src/test-vendor-invoice-routes-contract.ts
import { test } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'
import { pdfHash } from './services/poDedup'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

test('upload requires auth + an inventory role', async () => {
  await connectDB()
  expectDenied(await anon().post('/api/vendor-invoices/upload').send({ dataBase64: 'x' }))
  expectDenied(await as({ roles: ['siever'], orgId: 'A' }).post('/api/vendor-invoices/upload').send({ dataBase64: 'x' }))
})

test('upload blocks a re-upload of an already-confirmed invoice (pre-parse, by file hash)', async () => {
  await connectDB()
  const dataBase64 = 'JVBERi0xLjQK-fake'
  await VendorInvoiceDraft.create({ orgId: 'A', contentHash: pdfHash(dataBase64),
    vendorName: 'Rainier', invoiceNumber: 'INV-7', status: 'confirmed', createdBy: 'seed', lines: [] })
  const res = await as(INV).post('/api/vendor-invoices/upload').send({ dataBase64 })
  expectDenied(res, [409])
})

test('list + get are org-scoped', async () => {
  await connectDB()
  const mine = await VendorInvoiceDraft.create({ orgId: 'A', vendorName: 'V', status: 'review', createdBy: 'seed', lines: [] })
  const theirs = await VendorInvoiceDraft.create({ orgId: 'B', vendorName: 'V', status: 'review', createdBy: 'seed', lines: [] })
  const list = await as(INV).get('/api/vendor-invoices/')
  if (!list.body.some((d: any) => d._id === String(mine._id))) throw new Error('own draft missing from list')
  if (list.body.some((d: any) => d._id === String(theirs._id))) throw new Error('cross-org draft leaked into list')
  expectDenied(await as(INV).get(`/api/vendor-invoices/${theirs._id}`), [404])
})

test('cross-org mutations are unreachable (404)', async () => {
  await connectDB()
  const orgB = await VendorInvoiceDraft.create({
    orgId: 'B', vendorName: 'CrossOrg Vendor', status: 'review', createdBy: 'seed',
    lines: [{ description: 'Wheat', qty: 10, unit: 'kg', proposedName: 'Wheat', proposedVarietyKey: 'wheat', proposedCategory: 'grain', isNewMaterial: false }],
  })
  const orgAInv = as({ roles: ['inventory_manager'], orgId: 'A' })
  expectDenied(await orgAInv.patch(`/api/vendor-invoices/${orgB._id}/line/0`).send({ qty: 5 }), [404])
  expectDenied(await orgAInv.post(`/api/vendor-invoices/${orgB._id}/discard`), [404])
})

test('write endpoints reject a non-inventory role', async () => {
  await connectDB()
  const draft = await VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'OrgA Vendor', status: 'review', createdBy: 'seed',
    lines: [{ description: 'Rice', qty: 5, unit: 'kg', proposedName: 'Rice', proposedVarietyKey: 'rice', proposedCategory: 'grain', isNewMaterial: false }],
  })
  const siever = as({ roles: ['siever'], orgId: 'A' })
  expectDenied(await siever.patch(`/api/vendor-invoices/${draft._id}/line/0`).send({ qty: 2 }))
  expectDenied(await siever.post(`/api/vendor-invoices/${draft._id}/discard`))
})

test('in-review dedup returns the existing draft (no second parse, no 409)', async () => {
  await connectDB()
  const dataBase64 = 'JVBERi0xLjQK-review-dedup-test'
  const seeded = await VendorInvoiceDraft.create({
    orgId: 'A', contentHash: pdfHash(dataBase64), vendorName: 'Dedup Vendor',
    invoiceNumber: 'INV-DEDUP', status: 'review', createdBy: 'seed', lines: [],
  })
  const res = await as(INV).post('/api/vendor-invoices/upload').send({ dataBase64 })
  if (res.status !== 200) throw new Error(`expected 200 (dedup reuse), got ${res.status}: ${JSON.stringify(res.body)}`)
  if (res.body._id !== String(seeded._id)) throw new Error(`expected existing draft id ${seeded._id}, got ${res.body._id}`)
})
