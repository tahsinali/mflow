import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Expense from './models/Expense'
import AccountEntry from './models/AccountEntry'
import { as, expectDenied, makeOrg } from './test/http'

// Business expenses: supervisor/manager logs (photo mandatory) + plant-manager verification
// with rework/reject, self-scoped reads, and one already-SETTLED cash-out per logged expense.

let orgId: string
const alice = () => as({ uid: 'alice', roles: ['supervisor'], orgId, displayName: 'Alice' })   // logger
const bob = () => as({ uid: 'bob', roles: ['packer'], orgId, displayName: 'Bob' })              // not a logger
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const acc = () => as({ uid: 'acc', roles: ['accountant'], orgId, displayName: 'Accountant' })  // books/money role

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const line = (o: Record<string, unknown> = {}) => ({
  categoryKey: 'travel', amount: 500, expenseDate: '2026-07-20',
  receipts: [{ url: 'https://firebasestorage.googleapis.com/v0/b/x/o/r.jpg' }], ...o,
})

// Create a draft and return its id.
async function draft(client = alice(), lines: unknown[] = [line()], meta: Record<string, unknown> = {}) {
  const r = await client.post('/api/expenses').send({ lines, ...meta })
  expect(r.status).toBe(201)
  return r.body.id as string
}

test('categories endpoint returns the default starter set for a fresh org', async () => {
  const r = await alice().get('/api/expenses/categories')
  expect(r.status).toBe(200)
  expect(r.body.categories.map((c: any) => c.key)).toContain('travel')
})

test('happy path: log posts a settled cash-out; plant-manager verifies', async () => {
  const id = await draft(alice(), [line()], { payee: 'Ganesh Transport', paidVia: 'cash' })
  const logged = await alice().post(`/api/expenses/${id}/submit`)
  expect(logged.status).toBe(200)
  expect(logged.body.expense.status).toBe('logged')

  // A single AP entry, already settled (money already left the account).
  const entries = await AccountEntry.find({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entries).toHaveLength(1)
  expect(entries[0].get('status')).toBe('settled')
  expect(entries[0].get('amount')).toBe(500)
  expect(entries[0].get('party')?.name).toBe('Ganesh Transport')

  const ver = await pm().post(`/api/expenses/${id}/verify`)
  expect(ver.status).toBe(200)
  expect(ver.body.expense.status).toBe('verified')
  // Still settled after verification.
  const after = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(after?.get('status')).toBe('settled')
})

test('total is recomputed server-side and a client-sent total is ignored', async () => {
  const r = await alice().post('/api/expenses').send({
    total: 99999,
    lines: [line({ amount: 300 }), line({ amount: 200, categoryKey: 'food' })],
  })
  expect(r.status).toBe(201)
  expect(r.body.expense.total).toBe(500)
})

test('a non-logger role cannot create an expense', async () => {
  expectDenied(await bob().post('/api/expenses').send({ lines: [line()] }))
})

test('submit is blocked when a line has no receipt and no escape-hatch reason', async () => {
  const id = await draft(alice(), [line({ receipts: [] })])
  const blocked = await alice().post(`/api/expenses/${id}/submit`)
  expect(blocked.status).toBe(400)
  expect(blocked.body.error).toBe('receipt_required')
  // Escape hatch unblocks it.
  await alice().patch(`/api/expenses/${id}`).send({ lines: [line({ receipts: [], noReceipt: true, noReceiptReason: 'cash paid, no bill' })] })
  expect((await alice().post(`/api/expenses/${id}/submit`)).status).toBe(200)
})

test('unknown category is rejected', async () => {
  const r = await alice().post('/api/expenses').send({ lines: [line({ categoryKey: 'bribes' })] })
  expect(r.status).toBe(400)
  expect(r.body.error).toBe('unknown_category')
})

test('send back → edit → resubmit → verify', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  const sb = await pm().post(`/api/expenses/${id}/send-back`).send({ reason: 'receipt unreadable' })
  expect(sb.status).toBe(200)
  expect(sb.body.expense.status).toBe('needs_info')
  // Owner can edit while in needs_info, then resubmit — cash-out amount refreshes.
  await alice().patch(`/api/expenses/${id}`).send({ lines: [line({ amount: 450 })] })
  const re = await alice().post(`/api/expenses/${id}/submit`)
  expect(re.status).toBe(200)
  expect(re.body.expense.status).toBe('logged')
  expect(re.body.expense.history.map((h: any) => h.event)).toEqual(['logged', 'sent_back', 'resubmitted'])
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('amount')).toBe(450)
  expect((await pm().post(`/api/expenses/${id}/verify`)).status).toBe(200)
})

test('send-back and reject require a reason', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  expect((await pm().post(`/api/expenses/${id}/send-back`).send({})).status).toBe(400)
  expect((await pm().post(`/api/expenses/${id}/reject`).send({})).status).toBe(400)
})

test('reject is terminal and cancels the settled cash-out', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  const rej = await pm().post(`/api/expenses/${id}/reject`).send({ reason: 'logged in error' })
  expect(rej.status).toBe(200)
  expect(rej.body.expense.status).toBe('rejected')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
  // Terminal: cannot verify a rejected expense.
  expect((await pm().post(`/api/expenses/${id}/verify`)).status).toBe(409)
})

test('a verified expense can still be reversed by reject (cancels the cash-out)', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  await pm().post(`/api/expenses/${id}/verify`)
  const rej = await pm().post(`/api/expenses/${id}/reject`).send({ reason: 'wrong entry, reversed' })
  expect(rej.status).toBe(200)
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
})

test('self-scoping: another user cannot read, edit, or submit your expense', async () => {
  const id = await draft(alice())
  expectDenied(await bob().get(`/api/expenses/${id}`))
  expectDenied(await bob().patch(`/api/expenses/${id}`).send({ lines: [line()] }))
  expectDenied(await bob().post(`/api/expenses/${id}/submit`))
  // /mine is scoped to the caller.
  expect((await bob().get('/api/expenses/mine')).body.expenses).toHaveLength(0)
  expect((await alice().get('/api/expenses/mine')).body.expenses).toHaveLength(1)
})

test('only plant_manager can verify / send-back / reject or see the full queue', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  expectDenied(await alice().get('/api/expenses'))
  expectDenied(await alice().post(`/api/expenses/${id}/verify`))
  expectDenied(await bob().post(`/api/expenses/${id}/send-back`).send({ reason: 'x' }))
  expectDenied(await bob().post(`/api/expenses/${id}/reject`).send({ reason: 'x' }))
  expect((await pm().get('/api/expenses')).body.expenses).toHaveLength(1)
})

// analyst (2026-08-19): reads the full queue like a money role, but can never act on it — an
// expense is money OUT, an expense analyst's income/expense split shows read-only.
test('analyst reads the full queue and any single expense, but cannot verify/send-back/reject/mark-paid/log', async () => {
  const analyst = () => as({ uid: 'ana', roles: ['analyst'], orgId, displayName: 'Ana' })
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)

  const list = await analyst().get('/api/expenses')
  expect(list.status).toBe(200)
  expect(list.body.expenses).toHaveLength(1)
  expect((await analyst().get(`/api/expenses/${id}`)).status).toBe(200)

  expectDenied(await analyst().post('/api/expenses').send({ lines: [line()] }))
  expectDenied(await analyst().post(`/api/expenses/${id}/verify`))
  expectDenied(await analyst().post(`/api/expenses/${id}/send-back`).send({ reason: 'x' }))
  expectDenied(await analyst().post(`/api/expenses/${id}/reject`).send({ reason: 'x' }))
  expectDenied(await analyst().post(`/api/expenses/${id}/mark-paid`))
})

test('owner can withdraw a draft or logged expense; withdraw cancels the cash-out', async () => {
  const id = await draft()
  await alice().post(`/api/expenses/${id}/submit`)
  const w = await alice().post(`/api/expenses/${id}/withdraw`)
  expect(w.status).toBe(200)
  expect(w.body.expense.status).toBe('withdrawn')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
  // Cannot submit a withdrawn expense.
  expect((await alice().post(`/api/expenses/${id}/submit`)).status).toBe(409)
})

// ── owed-later (due) expenses + role-branched verification ─────────────────────

test('money role logs an owed-later bill → open payable + trusted-at-entry (verified)', async () => {
  const id = await draft(acc(), [line()], { paymentTiming: 'due', dueDate: '2026-08-15', payee: 'BESCOM' })
  const sub = await acc().post(`/api/expenses/${id}/submit`)
  expect(sub.status).toBe(200)
  expect(sub.body.expense.status).toBe('verified')       // money role skips the verify queue
  expect(sub.body.expense.paymentTiming).toBe('due')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('type')).toBe('payable')
  expect(entry?.get('status')).toBe('open')              // owed → in the forward projection
})

test('mark-paid on an owed-later bill stamps paidDate and settles the payable', async () => {
  const id = await draft(acc(), [line()], { paymentTiming: 'due', dueDate: '2026-08-15' })
  await acc().post(`/api/expenses/${id}/submit`)
  const mp = await acc().post(`/api/expenses/${id}/mark-paid`)
  expect(mp.status).toBe(200)
  expect(mp.body.expense.paidDate).toBeTruthy()
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('status')).toBe('settled')
})

test('field logger cannot create an owed-later bill (forced to paid) and goes to the verify queue', async () => {
  const id = await draft(alice(), [line()], { paymentTiming: 'due', dueDate: '2026-08-15' })
  expect((await Expense.findById(id))?.get('paymentTiming')).toBe('paid')   // supervisor forced to paid
  const sub = await alice().post(`/api/expenses/${id}/submit`)
  expect(sub.body.expense.status).toBe('logged')                            // non-money → verify queue
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': id })
  expect(entry?.get('status')).toBe('settled')                              // paid → settled cash-out
})

test('accountant can verify a field logger expense', async () => {
  const id = await draft(alice())
  await alice().post(`/api/expenses/${id}/submit`)
  const v = await acc().post(`/api/expenses/${id}/verify`)
  expect(v.status).toBe(200)
  expect(v.body.expense.status).toBe('verified')
})

test('cannot mark-paid a plain paid expense (no owed payable to settle)', async () => {
  const id = await draft(acc())
  await acc().post(`/api/expenses/${id}/submit`)
  expect((await acc().post(`/api/expenses/${id}/mark-paid`)).status).toBe(409)
})

// ── recurring templates → editable "expected" monthly drafts ───────────────────

const template = (o: Record<string, unknown> = {}) => ({ label: 'Office rent', categoryKey: 'travel', defaultAmount: 50000, dayOfMonth: 1, defaultTiming: 'paid', ...o })

test('a recurring template emits exactly one editable expected draft per month (idempotent)', async () => {
  expect((await pm().post('/api/expenses/recurring-templates').send(template({ defaultTiming: 'due' }))).status).toBe(201)
  const first = await acc().get('/api/expenses/expected')
  expect(first.status).toBe(200)
  expect(first.body.expenses).toHaveLength(1)
  expect(first.body.expenses[0].total).toBe(50000)          // prefilled from defaultAmount
  expect(first.body.expenses[0].source).toBe('recurring')
  expect(first.body.expenses[0].status).toBe('draft')
  expect((await acc().get('/api/expenses/expected')).body.expenses).toHaveLength(1)  // no duplicate on re-read
})

test('recording an expected draft with an edited amount posts a settled cash-out + verifies + drops out', async () => {
  await pm().post('/api/expenses/recurring-templates').send(template())
  const exp = (await acc().get('/api/expenses/expected')).body.expenses[0]
  const rec = await acc().post(`/api/expenses/${exp._id}/record`).send({ amount: 48000 })
  expect(rec.status).toBe(200)
  expect(rec.body.expense.status).toBe('verified')
  expect(rec.body.expense.total).toBe(48000)                // edited amount wins
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': exp._id })
  expect(entry?.get('status')).toBe('settled')              // paid timing → settled cash-out
  expect((await acc().get('/api/expenses/expected')).body.expenses).toHaveLength(0)  // recorded → no longer expected
})

test('recording a due-timing recurring draft posts an OPEN payable', async () => {
  await pm().post('/api/expenses/recurring-templates').send(template({ defaultTiming: 'due', dayOfMonth: 5 }))
  const exp = (await acc().get('/api/expenses/expected')).body.expenses[0]
  await acc().post(`/api/expenses/${exp._id}/record`).send({ amount: 50000 })
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'expense', 'source.id': exp._id })
  expect(entry?.get('type')).toBe('payable')
  expect(entry?.get('status')).toBe('open')
  expect(entry?.get('party')?.name).toBe('Office rent')   // named by the template label, not "Expense"
})

test('template config is plant-manager only; money roles read, non-money blocked', async () => {
  expect((await acc().post('/api/expenses/recurring-templates').send(template())).status).toBe(403)  // accountant can't config
  expect((await alice().get('/api/expenses/expected')).status).toBe(403)                             // supervisor not a money role
  expect((await pm().post('/api/expenses/recurring-templates').send(template())).status).toBe(201)
  expect((await acc().get('/api/expenses/recurring-templates')).body.templates).toHaveLength(1)      // accountant may read
})

test('monthly-totals sums recorded expenses by category for the requested month only', async () => {
  const jul1 = await draft(acc(), [line({ amount: 500, expenseDate: '2026-07-10' })])
  await acc().post(`/api/expenses/${jul1}/submit`)
  const jul2 = await draft(acc(), [line({ amount: 300, categoryKey: 'fuel', expenseDate: '2026-07-15' })])
  await acc().post(`/api/expenses/${jul2}/submit`)
  const jun = await draft(acc(), [line({ amount: 999, expenseDate: '2026-06-10' })])  // other month → excluded
  await acc().post(`/api/expenses/${jun}/submit`)
  const r = await acc().get('/api/expenses/monthly-totals?month=2026-07')
  expect(r.status).toBe(200)
  expect(r.body.total).toBe(800)
  expect(r.body.byCategory.find((c: any) => c.categoryKey === 'travel').total).toBe(500)
  expect(r.body.byCategory.find((c: any) => c.categoryKey === 'fuel').total).toBe(300)
  expect((await alice().get('/api/expenses/monthly-totals')).status).toBe(403)   // non-money blocked
})

const RURL = 'https://firebasestorage.googleapis.com/v0/b/x/o/late.jpg'

test('a receipt can be attached AFTER the expense is verified (late invoice)', async () => {
  // acc (money role) is trusted at entry → submit lands straight in 'verified'; noReceipt+reason clears the submit gate.
  const id = await draft(acc(), [line({ receipts: [], noReceipt: true, noReceiptReason: 'invoice pending' })])
  const sub = await acc().post(`/api/expenses/${id}/submit`)
  expect(sub.body.expense.status).toBe('verified')

  const r = await acc().post(`/api/expenses/${id}/receipt`).send({ photos: [RURL] })
  expect(r.status).toBe(200)
  const exp = await Expense.findById(id).lean() as any
  expect(exp.lines[0].receipts.map((x: any) => x.url)).toContain(RURL)
  expect(exp.lines[0].noReceipt).toBe(false)                       // attaching one clears the "no receipt" flag
  expect(exp.history.some((h: any) => h.event === 'receipt_added')).toBe(true)
})

test('a stranger cannot attach a receipt; a dead expense takes none', async () => {
  const id = await draft(alice())
  await alice().post(`/api/expenses/${id}/submit`)                 // logged
  expectDenied(await bob().post(`/api/expenses/${id}/receipt`).send({ photos: [RURL] }), [403])
  await pm().post(`/api/expenses/${id}/reject`).send({ reason: 'bogus' })
  expect((await alice().post(`/api/expenses/${id}/receipt`).send({ photos: [RURL] })).status).toBe(409)
})
