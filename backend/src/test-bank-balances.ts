import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'
import BankStatement from './models/BankStatement'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seedStmt(oid = orgId) {
  const s = await BankStatement.create({
    orgId: oid, month: '2026-07', accountLabel: 'HDFC Current', status: 'committed',
    openingBalance: 0, closingBalance: 1286274, uploadedBy: 'u', lines: [],
  })
  return String(s._id)
}

test('PATCH balances is money-gated', async () => {
  const id = await seedStmt()
  expectDenied(await as({ roles: ['packer'], orgId }).patch(`/api/bank-statements/${id}/balances`).send({ openingBalance: 100, closingBalance: 200 }))
})

test('plant_manager corrects opening/closing; audit stamped', async () => {
  const id = await seedStmt()
  const res = await pm().patch(`/api/bank-statements/${id}/balances`).send({ openingBalance: 133254, closingBalance: 1286274 })
  expect(res.status).toBe(200)
  expect(res.body.openingBalance).toBe(133254)
  const doc = await BankStatement.findById(id).lean() as any
  expect(doc.openingBalance).toBe(133254)
  expect(doc.closingBalance).toBe(1286274)
  expect(doc.balancesEditedBy).toBeTruthy()
  expect(doc.balancesEditedAt).toBeTruthy()
})

test('non-numeric balances rejected; overdraft (negative) allowed', async () => {
  const id = await seedStmt()
  expect((await pm().patch(`/api/bank-statements/${id}/balances`).send({ openingBalance: 'x', closingBalance: 5 })).status).toBe(400)
  const ok = await pm().patch(`/api/bank-statements/${id}/balances`).send({ openingBalance: -4200, closingBalance: 5 })
  expect(ok.status).toBe(200)
  expect(ok.body.openingBalance).toBe(-4200)
})

test('cannot edit another org\'s statement (orgId scoped)', async () => {
  const otherId = await seedStmt(await makeOrg())
  const res = await pm().patch(`/api/bank-statements/${otherId}/balances`).send({ openingBalance: 1, closingBalance: 2 })
  expect(res.status).toBe(404)
})
