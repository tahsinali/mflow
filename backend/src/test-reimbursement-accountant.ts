import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'
import ReimbursementClaim from './models/ReimbursementClaim'

let orgId: string
const acct = () => as({ roles: ['accountant'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seedClaim() {
  const c = await ReimbursementClaim.create({
    orgId, submittedBy: 'someone-else', createdBy: 'someone-else', submittedByName: 'Ravi', status: 'submitted', total: 500,
    lines: [{ categoryKey: 'travel', categoryLabel: 'Travel', amount: 500, expenseDate: new Date('2026-07-10') }],
  })
  return String(c._id)
}

test('accountant can read the full reimbursement register', async () => {
  await seedClaim()
  const res = await acct().get('/api/reimbursements')
  expect(res.status).toBe(200)
  expect(res.body.claims.length).toBe(1)
  expect(res.body.claims[0].submittedByName).toBe('Ravi')
})

test('accountant can read a claim they did not submit', async () => {
  const id = await seedClaim()
  const res = await acct().get(`/api/reimbursements/${id}`)
  expect(res.status).toBe(200)
})

test('accountant CANNOT approve/reject/mark-paid (plant_manager only)', async () => {
  const id = await seedClaim()
  expectDenied(await acct().post(`/api/reimbursements/${id}/approve`), [403])
  expectDenied(await acct().post(`/api/reimbursements/${id}/reject`).send({ reason: 'no' }), [403])
  expectDenied(await acct().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'bank' }), [403])
})

test('a floor role still cannot read the register', async () => {
  await seedClaim()
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reimbursements'))
})

// analyst (2026-08-19): same read-only register access as accountant — a claim is money OUT, an
// expense, which analyst's income/expense split shows read-only. Never claims/acts, deliberately
// excluded from CLAIM_ROLES.
const analyst = () => as({ roles: ['analyst'], orgId })

test('analyst can read the full reimbursement register and any single claim', async () => {
  await seedClaim()
  const res = await analyst().get('/api/reimbursements')
  expect(res.status).toBe(200)
  expect(res.body.claims.length).toBe(1)
  const id = res.body.claims[0]._id
  expect((await analyst().get(`/api/reimbursements/${id}`)).status).toBe(200)
})

test('analyst CANNOT approve/reject/mark-paid, and cannot file a claim', async () => {
  const id = await seedClaim()
  expectDenied(await analyst().post(`/api/reimbursements/${id}/approve`), [403])
  expectDenied(await analyst().post(`/api/reimbursements/${id}/reject`).send({ reason: 'no' }), [403])
  expectDenied(await analyst().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'bank' }), [403])
  expectDenied(await analyst().post('/api/reimbursements').send({
    lines: [{ categoryKey: 'travel', amount: 100, expenseDate: '2026-07-10' }],
  }), [403])
})

// hr (2026-08-19): payout execution only — reads the register and marks approved claims paid, but
// gets no approve/reject/send-back power (stays plant_manager-only) and cannot file a claim.
const hr = () => as({ roles: ['hr'], orgId })

test('hr can read the full reimbursement register and mark an approved claim paid', async () => {
  const id = await seedClaim()
  await ReimbursementClaim.updateOne({ _id: id }, { $set: { status: 'approved' } })
  const list = await hr().get('/api/reimbursements')
  expect(list.status).toBe(200)
  expect(list.body.claims.length).toBe(1)
  const res = await hr().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'bank' })
  expect(res.status).toBe(200)
  expect(res.body.claim.status).toBe('paid')
})

test('hr CANNOT approve/reject/send-back, and cannot file a claim', async () => {
  const id = await seedClaim()
  expectDenied(await hr().post(`/api/reimbursements/${id}/approve`), [403])
  expectDenied(await hr().post(`/api/reimbursements/${id}/reject`).send({ reason: 'no' }), [403])
  expectDenied(await hr().post(`/api/reimbursements/${id}/send-back`).send({ reason: 'no' }), [403])
  expectDenied(await hr().post('/api/reimbursements').send({
    lines: [{ categoryKey: 'travel', amount: 100, expenseDate: '2026-07-10' }],
  }), [403])
})

test('hr cannot mark paid a claim that is not yet approved', async () => {
  const id = await seedClaim() // still 'submitted'
  expectDenied(await hr().post(`/api/reimbursements/${id}/mark-paid`).send({ payoutMethod: 'bank' }), [409])
})
