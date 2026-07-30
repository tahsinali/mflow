import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('wages are money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/wages?month=2026-08'))
  expectDenied(await as({ roles: ['packer'], orgId }).post('/api/reports/wages').send({ workerName: 'X', monthlyWage: 100, effectiveMonth: '2026-08' }))
})

test('create + list wages returns rows and pool total', async () => {
  await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-08' })
  await pm().post('/api/reports/wages').send({ workerName: 'Sita', monthlyWage: 16000, effectiveMonth: '2026-08' })
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.wages).toHaveLength(2)
  expect(res.body.pool).toBe(34000)
})

test('inactive wage excluded from pool; other org excluded', async () => {
  const r = await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-08' })
  await pm().patch(`/api/reports/wages/${r.body._id}`).send({ active: false })
  const other = await makeOrg()
  await as({ roles: ['plant_manager'], orgId: other }).post('/api/reports/wages').send({ workerName: 'Z', monthlyWage: 999, effectiveMonth: '2026-08' })
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.body.pool).toBe(0)
})

test('bad effectiveMonth rejected on POST', async () => {
  const res = await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-13' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('wages_invalid')
  const listRes = await pm().get('/api/reports/wages?month=2026-13')
  expect(listRes.body.wages).toHaveLength(0)
})

test('negative monthlyWage rejected on PATCH; pool unchanged', async () => {
  const r = await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-08' })
  const patchRes = await pm().patch(`/api/reports/wages/${r.body._id}`).send({ monthlyWage: -18000 })
  expect(patchRes.status).not.toBe(200)
  const listRes = await pm().get('/api/reports/wages?month=2026-08')
  expect(listRes.body.pool).toBe(18000)
  expect(listRes.body.wages[0].monthlyWage).toBe(18000)
})
