import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import AccountEntry from './models/AccountEntry'
import { as, expectDenied, makeOrg } from './test/http'

// Accounts read + settle + opening-balance surface. Plant-manager only (₹ gating).

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const entry = (o: Record<string, unknown> = {}) => AccountEntry.create({
  orgId, type: 'receivable', amount: 100, status: 'open',
  dueDate: new Date(Date.now() + 3 * 86_400_000),
  source: { kind: 'challan', id: new mongoose.Types.ObjectId(), ref: 'CH' }, ...o,
})

test('cashflow + lists are plant-manager only', async () => {
  expectDenied(await as({ roles: ['inventory_manager'], orgId }).get('/api/accounts/cashflow'))
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/accounts/receivables'))
})

test('cashflow returns opening balance, committed pipeline, totals, and weekly buckets', async () => {
  await pm().patch('/api/accounts/opening-balance').send({ cashOnHand: 5000 })
  await entry({ type: 'receivable', amount: 300 })
  await entry({ type: 'payable', amount: 200, source: { kind: 'material_po', id: new mongoose.Types.ObjectId(), ref: 'PO' } })
  await entry({ type: 'payable', status: 'committed', dueDate: null, amount: 999, source: { kind: 'material_po', id: new mongoose.Types.ObjectId(), ref: 'PO2' } })
  const cf = (await pm().get('/api/accounts/cashflow?weeks=4')).body
  expect(cf.openingBalance).toBe(5000)
  expect(cf.committed).toBe(999)
  expect(cf.totals.arOutstanding).toBe(300)
  expect(cf.totals.apDue).toBe(200)
  expect(cf.weeks).toHaveLength(4)
})

test('settle then unsettle an entry', async () => {
  const e = await entry({})
  expect((await pm().post(`/api/accounts/${e._id}/settle`)).status).toBe(200)
  expect((await AccountEntry.findById(e._id))!.get('status')).toBe('settled')
  expect((await pm().post(`/api/accounts/${e._id}/unsettle`)).status).toBe(200)
  expect((await AccountEntry.findById(e._id))!.get('status')).toBe('open') // had a dueDate
})

test('opening-balance PATCH persists + validates', async () => {
  expect((await pm().patch('/api/accounts/opening-balance').send({ cashOnHand: 'nope' })).status).toBe(400)
  const ok = await pm().patch('/api/accounts/opening-balance').send({ cashOnHand: 12345, asOf: '2026-07-10' })
  expect(ok.status).toBe(200)
  expect(ok.body.cashOnHand).toBe(12345)
})

test('manual sweep is plant-manager only + returns the cash snapshot', async () => {
  expectDenied(await as({ roles: ['ops_manager'], orgId }).post('/api/accounts/sweep'))
  await entry({ type: 'receivable', amount: 300 })
  await entry({ type: 'payable', status: 'committed', dueDate: null, amount: 999,
    source: { kind: 'material_po', id: new mongoose.Types.ObjectId(), ref: 'PO' } })
  const r = await pm().post('/api/accounts/sweep')
  expect(r.status).toBe(200)
  expect(r.body.snapshot.arOutstanding).toBe(300)
  expect(r.body.snapshot.committed).toBe(999)
  expect(r.body.internalSent).toBe(false) // no RESEND_API_KEY in tests → no email
})
