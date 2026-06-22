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
