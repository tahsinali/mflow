import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlanTarget from './models/PlanTarget'
import { as } from './test/http'

const ORG = 'planner-targets'
const pm = () => as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
const body = { ourSku: 'MS-A', step: 'stickering', start: '2026-11-04', units: 900 }

test('work targets: set, change and clear one, scoped to the org and the window', async () => {
  await connectDB()
  expect((await pm().put('/api/planner/targets').send(body)).status).toBe(200)
  expect((await pm().put('/api/planner/targets').send({ ...body, units: 1200 })).status).toBe(200)
  const got = await pm().get('/api/planner/targets?start=2026-11-04')
  expect(got.body).toEqual([{ ourSku: 'MS-A', step: 'stickering', units: 1200 }])
  expect((await pm().get('/api/planner/targets?start=2026-11-11')).body).toEqual([])
  expect((await as({ roles: ['plant_manager'], orgId: 'other-org', uid: 'x' }).get('/api/planner/targets?start=2026-11-04')).body).toEqual([])
  expect((await PlanTarget.findOne({ orgId: ORG }).lean() as any).updatedBy).toBe('pm')

  // null goes back to the PO quantity.
  expect((await pm().put('/api/planner/targets').send({ ...body, units: null })).status).toBe(200)
  expect((await pm().get('/api/planner/targets?start=2026-11-04')).body).toEqual([])
})

test('work targets: editors only, and only stickering and batch-coding', async () => {
  await connectDB()
  const packer = as({ roles: ['packer'], orgId: ORG, uid: 'p' })
  expect((await packer.get('/api/planner/targets?start=2026-11-04')).status).toBe(403)
  expect((await packer.put('/api/planner/targets').send(body)).status).toBe(403)
  expect((await pm().get('/api/planner/targets')).status).toBe(400)
  expect((await pm().put('/api/planner/targets').send({ ...body, step: 'filling_casing' })).status).toBe(400)
  expect((await pm().put('/api/planner/targets').send({ ...body, units: -1 })).status).toBe(400)
  expect((await pm().put('/api/planner/targets').send({ ...body, start: 'soon' })).status).toBe(400)
})
