import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import AccountEntry from './models/AccountEntry'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import { applyExpected, stillExpected } from './services/receivableExpected'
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

test('receivables join in dispatch context (date, qty, PO numbers) from the source challan', async () => {
  const challan = await Challan.create({
    orgId, clientGstin: '29ABCDE1234F1Z5', clientName: 'Acme Foods', createdBy: 'seed',
    challanNo: 'CH-42', externalInvoiceNo: 'INV-77', poNumbers: ['PO-1001', 'PO-1002'], dispatchedAt: new Date('2026-07-15'),
    lines: [
      { jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 120, dispatchedWeightKg: 600 },
      { jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 80, dispatchedWeightKg: 400 },
    ],
  })
  await entry({ type: 'receivable', amount: 5000, source: { kind: 'challan', id: challan._id, ref: 'CH-42' } })

  const res = await pm().get('/api/accounts/receivables')
  expect(res.status).toBe(200)
  const row = res.body.entries.find((e: any) => e.source?.ref === 'CH-42')
  expect(row.dispatch.dispatchedAt).toContain('2026-07-15')
  expect(row.dispatch.invoiceNo).toBe('INV-77')
  expect(row.dispatch.poNumbers).toEqual(['PO-1001', 'PO-1002'])
  expect(row.dispatch.units).toBe(200)
  expect(row.dispatch.weightKg).toBe(1000)
})

test('a receivable with no matching challan simply omits dispatch context (no crash)', async () => {
  await entry({ type: 'receivable', amount: 100, source: { kind: 'challan', id: new mongoose.Types.ObjectId(), ref: 'CH-GONE' } })
  const res = await pm().get('/api/accounts/receivables')
  expect(res.status).toBe(200)
  const row = res.body.entries.find((e: any) => e.source?.ref === 'CH-GONE')
  expect(row.dispatch).toBeUndefined()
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

test('the Ledger dates open receivables by the days a client actually takes; stored due date and undated credits untouched', async () => {
  const DAY = 86_400_000, issuedAt = new Date(Date.now() - 2 * DAY), agreed = new Date(issuedAt.getTime() + 40 * DAY)
  const party = { gstin: '29AAA', name: 'Acme' }
  const put = (b: object) => pm().put('/api/client-terms').send({ clientGstin: '29AAA', clientName: 'Acme', paymentTermsDays: 40, ...b })
  expect((await put({ actualPaymentDays: 900 })).status).toBe(400)
  const open = await entry({ party, issuedAt, dueDate: agreed })
  const paid = await entry({ party, issuedAt, dueDate: agreed, status: 'settled' })
  const credit = await entry({ party, issuedAt, dueDate: null, amount: -20, source: { kind: 'grn_credit', id: new mongoose.Types.ObjectId(), ref: 'PO' } })
  const other = await entry({ party: { gstin: '29BBB' }, issuedAt, dueDate: agreed, amount: 7 })
  const rows = async () => new Map<string, any>((await pm().get('/api/accounts/receivables')).body.entries.map((e: any) => [e._id, e]))
  const weeksIn = async () => (await pm().get('/api/accounts/cashflow?weeks=3')).body.weeks.reduce((s: number, w: any) => s + w.in, 0)

  expect((await rows()).get(String(open._id)).agreedDueDate).toBeUndefined()   // no figure set → agreed terms, as before
  expect(await weeksIn()).toBe(0)

  expect((await put({ actualPaymentDays: 7 })).status).toBe(200)
  const r = await rows()
  expect(r.get(String(open._id))).toMatchObject({ dueDate: new Date(issuedAt.getTime() + 7 * DAY).toISOString(), agreedDueDate: agreed.toISOString() })
  expect(r.get(String(paid._id)).dueDate).toBe(agreed.toISOString())
  expect(r.get(String(credit._id)).dueDate ?? null).toBeNull()
  expect(r.get(String(other._id)).dueDate).toBe(agreed.toISOString())
  expect(await weeksIn()).toBe(100)
  expect((await AccountEntry.findById(open._id).lean() as any).dueDate.toISOString()).toBe(agreed.toISOString())

  expect((await put({ actualPaymentDays: null })).status).toBe(200)            // blank → back to the terms
  expect(await ClientTerms.findOne({ orgId, clientGstin: '29AAA' }).lean()).toMatchObject({ actualPaymentDays: null, paymentTermsDays: 40 })
  expect(await weeksIn()).toBe(0)
})

const target = (o: object = {}) => ({ rowId: 'r1', ids: ['a'], basis: 'grn', invoiceValue: 1050, grnValue: null, taxRatio: 1 / 1.05, creditNotes: 0, paid: 0, ...o }) as any

test('still expected on an invoice: GRN value less TDS, credit notes and payments', () => {
  expect(stillExpected(target())).toBe(1049)                                                       // no GRN yet → invoice − TDS
  expect(stillExpected(target({ grnValue: 840 }))).toBe(839.2)
  expect(stillExpected(target({ basis: 'invoice', grnValue: 840 }))).toBe(839)                     // Noice pays its GRN value too
  expect(stillExpected(target({ basis: 'invoice', grnValue: 840, creditNotes: 210 }))).toBe(839)   // same shortfall, not taken twice
  expect(stillExpected(target({ paid: 400 }))).toBe(649)
  expect(stillExpected(target({ basis: 'invoice', grnValue: 840, paid: 839.2 }))).toBe(0)          // paid on its GRN
  expect(stillExpected(target({ basis: 'invoice', grnValue: 840, paid: 836.9 }))).toBe(2.1)        // clearly more to come
  expect(stillExpected(target({ basis: 'invoice', grnValue: 840, paid: 837.5 }))).toBe(0)          // only a rounding tail left
})

test('expected amounts: a delivery entered twice counts once, credits count nothing, unknown bills keep their amount', () => {
  const e = (kind: string, id: string, amount: number, o: object = {}) => ({ type: 'receivable', status: 'open', amount, source: { kind, id }, ...o }) as any
  const rows = [e('challan', 'a', 1050), e('imported_invoice', 'b', 1050), e('grn_credit', 'g', -90), e('credit_note', 'c', -50), e('challan', 'zz', 77), e('challan', 'a', 1050, { status: 'settled' })]
  applyExpected(rows, [target({ ids: ['a', 'b'] })])
  expect(rows.map(r => r.expectedAmount)).toEqual([1049, 0, 0, 0, undefined, undefined])
})

test('Owed to us = what clients should still pay, not the sum of ledger rows; list and timeline agree', async () => {
  const gstin = '29ABCDE1234F1Z5'
  const ch = await Challan.create({ orgId, clientGstin: gstin, clientName: 'Acme', createdBy: 'seed', challanNo: 'CH-9', externalInvoiceNo: 'MS9001',
    poNumbers: ['PO-9'], dispatchedAt: new Date(Date.now() - 86_400_000), status: 'dispatched', isTest: false, gstMode: 'intra',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  const party = { gstin, name: 'Acme' }
  const open = await entry({ party, amount: 1050, issuedAt: ch.get('dispatchedAt'), source: { kind: 'challan', id: ch._id, ref: 'CH-9' } })
  await entry({ party, amount: -300, dueDate: null, source: { kind: 'grn_credit', id: new mongoose.Types.ObjectId(), ref: 'PO-OLD' } })  // credit on an invoice already paid
  const [list, cf] = await Promise.all([pm().get('/api/accounts/receivables'), pm().get('/api/accounts/cashflow?weeks=4')])
  expect(list.body.entries.find((e: any) => e._id === String(open._id))).toMatchObject({ amount: 1050, expectedAmount: 1049 })
  expect(cf.body.totals.arOutstanding).toBe(1049)
  expect((await AccountEntry.findById(open._id))!.get('amount')).toBe(1050)
})
