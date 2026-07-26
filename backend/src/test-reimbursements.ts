import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ReimbursementClaim from './models/ReimbursementClaim'
import AccountEntry from './models/AccountEntry'
import { as, expectDenied, makeOrg } from './test/http'

// Reimbursements: oversight-staff-submit + plant-manager approval flow with rework, receipt policy,
// self-scoped reads, and one AP payable per approved claim. Claiming is limited to managers,
// supervisors, and accounting — floor workers are denied (see the last test).

let orgId: string
const alice = () => as({ uid: 'alice', roles: ['supervisor'], orgId, displayName: 'Alice' })       // claimant
const bob = () => as({ uid: 'bob', roles: ['inventory_manager'], orgId, displayName: 'Bob' })       // another claimant
const worker = () => as({ uid: 'worker', roles: ['packer'], orgId, displayName: 'Floor' })          // floor — no access
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const line = (o: Record<string, unknown> = {}) => ({
  categoryKey: 'travel', amount: 500, expenseDate: '2026-07-20',
  receipts: [{ url: 'https://firebasestorage.googleapis.com/v0/b/x/o/r.jpg' }], ...o,
})

// Create a draft and return its id.
async function draft(client = alice(), lines: unknown[] = [line()]) {
  const r = await client.post('/api/reimbursements').send({ lines })
  expect(r.status).toBe(201)
  return r.body.id as string
}

test('categories endpoint returns the default starter set for a fresh org', async () => {
  const r = await alice().get('/api/reimbursements/categories')
  expect(r.status).toBe(200)
  expect(r.body.categories.map((c: any) => c.key)).toContain('travel')
})

test('happy path: create → submit → approve → mark paid, with a single settling payable', async () => {
  const id = await draft()
  expect((await alice().post(`/api/reimbursements/${id}/submit`)).status).toBe(200)
  expect((await pm().post(`/api/reimbursements/${id}/approve`)).status).toBe(200)

  const open = await AccountEntry.find({ orgId, 'source.kind': 'reimbursement', 'source.id': id })
  expect(open).toHaveLength(1)
  expect(open[0].get('status')).toBe('open')
  expect(open[0].get('amount')).toBe(500)

  const paid = await pm().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'bank' })
  expect(paid.status).toBe(200)
  expect(paid.body.claim.status).toBe('paid')
  const settled = await AccountEntry.findOne({ orgId, 'source.kind': 'reimbursement', 'source.id': id })
  expect(settled?.get('status')).toBe('settled')
})

test('total is recomputed server-side and a client-sent total is ignored', async () => {
  const r = await alice().post('/api/reimbursements').send({
    total: 99999,
    lines: [line({ amount: 300 }), line({ amount: 200, categoryKey: 'food' })],
  })
  expect(r.status).toBe(201)
  expect(r.body.claim.total).toBe(500)
})

test('submit is blocked when a line has no receipt and no escape-hatch reason', async () => {
  const id = await draft(alice(), [line({ receipts: [] })])
  const blocked = await alice().post(`/api/reimbursements/${id}/submit`)
  expect(blocked.status).toBe(400)
  expect(blocked.body.error).toBe('receipt_required')
  // Escape hatch unblocks it.
  await alice().patch(`/api/reimbursements/${id}`).send({ lines: [line({ receipts: [], noReceipt: true, noReceiptReason: 'lost it' })] })
  expect((await alice().post(`/api/reimbursements/${id}/submit`)).status).toBe(200)
})

test('unknown category is rejected', async () => {
  const r = await alice().post('/api/reimbursements').send({ lines: [line({ categoryKey: 'bribes' })] })
  expect(r.status).toBe(400)
  expect(r.body.error).toBe('unknown_category')
})

test('send back → edit → resubmit → approve', async () => {
  const id = await draft()
  await alice().post(`/api/reimbursements/${id}/submit`)
  const sb = await pm().post(`/api/reimbursements/${id}/send-back`).send({ reason: 'receipt unreadable' })
  expect(sb.status).toBe(200)
  expect(sb.body.claim.status).toBe('needs_info')
  // Owner can edit while in needs_info, then resubmit.
  await alice().patch(`/api/reimbursements/${id}`).send({ lines: [line({ amount: 450 })] })
  const re = await alice().post(`/api/reimbursements/${id}/submit`)
  expect(re.status).toBe(200)
  expect(re.body.claim.status).toBe('submitted')
  expect(re.body.claim.history.map((h: any) => h.event)).toEqual(['submitted', 'sent_back', 'resubmitted'])
  expect((await pm().post(`/api/reimbursements/${id}/approve`)).status).toBe(200)
})

test('send-back and reject require a reason', async () => {
  const id = await draft()
  await alice().post(`/api/reimbursements/${id}/submit`)
  expect((await pm().post(`/api/reimbursements/${id}/send-back`).send({})).status).toBe(400)
  expect((await pm().post(`/api/reimbursements/${id}/reject`).send({})).status).toBe(400)
})

test('reject is terminal; rejecting after approve cancels the payable', async () => {
  const id = await draft()
  await alice().post(`/api/reimbursements/${id}/submit`)
  await pm().post(`/api/reimbursements/${id}/approve`)
  const rej = await pm().post(`/api/reimbursements/${id}/reject`).send({ reason: 'not reimbursable' })
  expect(rej.status).toBe(200)
  expect(rej.body.claim.status).toBe('rejected')
  const entry = await AccountEntry.findOne({ orgId, 'source.kind': 'reimbursement', 'source.id': id })
  expect(entry?.get('status')).toBe('cancelled')
  // Terminal: cannot approve a rejected claim.
  expect((await pm().post(`/api/reimbursements/${id}/approve`)).status).toBe(409)
})

test('self-scoping: another user cannot read, edit, or submit your claim', async () => {
  const id = await draft(alice())
  expectDenied(await bob().get(`/api/reimbursements/${id}`))
  expectDenied(await bob().patch(`/api/reimbursements/${id}`).send({ lines: [line()] }))
  expectDenied(await bob().post(`/api/reimbursements/${id}/submit`))
  // /mine is scoped to the caller.
  expect((await bob().get('/api/reimbursements/mine')).body.claims).toHaveLength(0)
  expect((await alice().get('/api/reimbursements/mine')).body.claims).toHaveLength(1)
})

test('only plant_manager can approve / send-back / reject / mark-paid or see the full queue', async () => {
  const id = await draft()
  await alice().post(`/api/reimbursements/${id}/submit`)
  expectDenied(await alice().get('/api/reimbursements'))
  expectDenied(await alice().post(`/api/reimbursements/${id}/approve`))
  expectDenied(await bob().post(`/api/reimbursements/${id}/send-back`).send({ reason: 'x' }))
  expectDenied(await bob().post(`/api/reimbursements/${id}/reject`).send({ reason: 'x' }))
  // pm sees it in the queue.
  expect((await pm().get('/api/reimbursements')).body.claims).toHaveLength(1)
})

test('floor workers cannot use reimbursements at all', async () => {
  expectDenied(await worker().get('/api/reimbursements/categories'))
  expectDenied(await worker().get('/api/reimbursements/mine'))
  expectDenied(await worker().post('/api/reimbursements').send({ lines: [line()] }))
})

test('mark-paid requires a valid payout method and an approved claim', async () => {
  const id = await draft()
  await alice().post(`/api/reimbursements/${id}/submit`)
  // Not yet approved.
  expect((await pm().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'cash' })).status).toBe(409)
  await pm().post(`/api/reimbursements/${id}/approve`)
  expect((await pm().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'crypto' })).status).toBe(400)
  expect((await pm().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'cash' })).status).toBe(200)
})

test('owner can withdraw a draft or submitted claim', async () => {
  const id = await draft()
  const w = await alice().post(`/api/reimbursements/${id}/withdraw`)
  expect(w.status).toBe(200)
  expect(w.body.claim.status).toBe('withdrawn')
  // Cannot submit a withdrawn claim.
  expect((await alice().post(`/api/reimbursements/${id}/submit`)).status).toBe(409)
})
