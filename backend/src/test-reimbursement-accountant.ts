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
