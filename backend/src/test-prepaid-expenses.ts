import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PrepaidExpense from './models/PrepaidExpense'
import AccountEntry from './models/AccountEntry'
import { as, expectDenied, makeOrg } from './test/http'

// Pre-paid business expenses: supervisor/manager logs (photo mandatory) + plant-manager verification
// with rework/reject, self-scoped reads, and one already-SETTLED cash-out per logged expense.

let orgId: string
const alice = () => as({ uid: 'alice', roles: ['supervisor'], orgId, displayName: 'Alice' })   // logger
const bob = () => as({ uid: 'bob', roles: ['packer'], orgId, displayName: 'Bob' })              // not a logger
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const line = (o: Record<string, unknown> = {}) => ({
  categoryKey: 'travel', amount: 500, expenseDate: '2026-07-20',
  receipts: [{ url: 'https://firebasestorage.googleapis.com/v0/b/x/o/r.jpg' }], ...o,
})

// Create a draft and return its id.
async function draft(client = alice(), lines: unknown[] = [line()], meta: Record<string, unknown> = {}) {
  const r = await client.post('/api/prepaid-expenses').send({ lines, ...meta })
  expect(r.status).toBe(201)
  return r.body.id as string
}

test('categories endpoint returns the default starter set for a fresh org', async () => {
  const r = await alice().get('/api/prepaid-expenses/categories')
  expect(r.status).toBe(200)
  expect(r.body.categories.map((c: any) => c.key)).toContain('travel')
})

test('happy path: log posts a settled cash-out; plant-manager verifies', async () => {
  const id = await draft(alice(), [line()], { payee: 'Ganesh Transport', paidVia: 'cash' })
  const logged = await alice().post(`/api/prepaid-expenses/${id}/submit`)
  expect(logged.status).toBe(200)
  expect(logged.body.expense.status).toBe('logged')

  // A single AP entry, already settled (money already left the account).
  const entries = await AccountEntry.find({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(entries).toHaveLength(1)
  expect(entries[0].get('status')).toBe('settled')
  expect(entries[0].get('amount')).toBe(500)
  expect(entries[0].get('party')?.name).toBe('Ganesh Transport')

  const ver = await pm().post(`/api/prepaid-expenses/${id}/verify`)
  expect(ver.status).toBe(200)
  expect(ver.body.expense.status).toBe('verified')
  // Still settled after verification.
  const after = await AccountEntry.findOne({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(after?.get('status')).toBe('settled')
})

test('total is recomputed server-side and a client-sent total is ignored', async () => {
  const r = await alice().post('/api/prepaid-expenses').send({
    total: 99999,
    lines: [line({ amount: 300 }), line({ amount: 200, categoryKey: 'food' })],
  })
  expect(r.status).toBe(201)
  expect(r.body.expense.total).toBe(500)
})

test('a non-logger role cannot create an expense', async () => {
  expectDenied(await bob().post('/api/prepaid-expenses').send({ lines: [line()] }))
})

test('submit is blocked when a line has no receipt and no escape-hatch reason', async () => {
  const id = await draft(alice(), [line({ receipts: [] })])
  const blocked = await alice().post(`/api/prepaid-expenses/${id}/submit`)
  expect(blocked.status).toBe(400)
  expect(blocked.body.error).toBe('receipt_required')
  // Escape hatch unblocks it.
  await alice().patch(`/api/prepaid-expenses/${id}`).send({ lines: [line({ receipts: [], noReceipt: true, noReceiptReason: 'cash paid, no bill' })] })
  expect((await alice().post(`/api/prepaid-expenses/${id}/submit`)).status).toBe(200)
})

test('unknown category is rejected', async () => {
  const r = await alice().post('/api/prepaid-expenses').send({ lines: [line({ categoryKey: 'bribes' })] })
  expect(r.status).toBe(400)
  expect(r.body.error).toBe('unknown_category')
})

test('send back → edit → resubmit → verify', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  const sb = await pm().post(`/api/prepaid-expenses/${id}/send-back`).send({ reason: 'receipt unreadable' })
  expect(sb.status).toBe(200)
  expect(sb.body.expense.status).toBe('needs_info')
  // Owner can edit while in needs_info, then resubmit — cash-out amount refreshes.
  await alice().patch(`/api/prepaid-expenses/${id}`).send({ lines: [line({ amount: 450 })] })
  const re = await alice().post(`/api/prepaid-expenses/${id}/submit`)
  expect(re.status).toBe(200)
  expect(re.body.expense.status).toBe('logged')
  expect(re.body.expense.history.map((h: any) => h.event)).toEqual(['logged', 'sent_back', 'resubmitted'])
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(entry?.get('amount')).toBe(450)
  expect((await pm().post(`/api/prepaid-expenses/${id}/verify`)).status).toBe(200)
})

test('send-back and reject require a reason', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  expect((await pm().post(`/api/prepaid-expenses/${id}/send-back`).send({})).status).toBe(400)
  expect((await pm().post(`/api/prepaid-expenses/${id}/reject`).send({})).status).toBe(400)
})

test('reject is terminal and cancels the settled cash-out', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  const rej = await pm().post(`/api/prepaid-expenses/${id}/reject`).send({ reason: 'logged in error' })
  expect(rej.status).toBe(200)
  expect(rej.body.expense.status).toBe('rejected')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
  // Terminal: cannot verify a rejected expense.
  expect((await pm().post(`/api/prepaid-expenses/${id}/verify`)).status).toBe(409)
})

test('a verified expense can still be reversed by reject (cancels the cash-out)', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  await pm().post(`/api/prepaid-expenses/${id}/verify`)
  const rej = await pm().post(`/api/prepaid-expenses/${id}/reject`).send({ reason: 'wrong entry, reversed' })
  expect(rej.status).toBe(200)
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
})

test('self-scoping: another user cannot read, edit, or submit your expense', async () => {
  const id = await draft(alice())
  expectDenied(await bob().get(`/api/prepaid-expenses/${id}`))
  expectDenied(await bob().patch(`/api/prepaid-expenses/${id}`).send({ lines: [line()] }))
  expectDenied(await bob().post(`/api/prepaid-expenses/${id}/submit`))
  // /mine is scoped to the caller.
  expect((await bob().get('/api/prepaid-expenses/mine')).body.expenses).toHaveLength(0)
  expect((await alice().get('/api/prepaid-expenses/mine')).body.expenses).toHaveLength(1)
})

test('only plant_manager can verify / send-back / reject or see the full queue', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  expectDenied(await alice().get('/api/prepaid-expenses'))
  expectDenied(await alice().post(`/api/prepaid-expenses/${id}/verify`))
  expectDenied(await bob().post(`/api/prepaid-expenses/${id}/send-back`).send({ reason: 'x' }))
  expectDenied(await bob().post(`/api/prepaid-expenses/${id}/reject`).send({ reason: 'x' }))
  expect((await pm().get('/api/prepaid-expenses')).body.expenses).toHaveLength(1)
})

test('owner can withdraw a draft or logged expense; withdraw cancels the cash-out', async () => {
  const id = await draft()
  await alice().post(`/api/prepaid-expenses/${id}/submit`)
  const w = await alice().post(`/api/prepaid-expenses/${id}/withdraw`)
  expect(w.status).toBe(200)
  expect(w.body.expense.status).toBe('withdrawn')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'prepaid_expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
  // Cannot submit a withdrawn expense.
  expect((await alice().post(`/api/prepaid-expenses/${id}/submit`)).status).toBe(409)
})
