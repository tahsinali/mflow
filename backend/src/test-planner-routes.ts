import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, anon, expectDenied, makeUser } from './test/http'
import { localDateKey } from './services/attendance'
import { shiftDate } from './services/attendanceCalendar'

const A = 'planner-route-a', B = 'planner-route-b'
const today = () => localDateKey(new Date(), 'Asia/Kolkata')
const sup = (orgId = A) => as({ roles: ['supervisor'], orgId, uid: 'sup' })

async function setup() {
  await connectDB()
  await PlannerProduct.create({ orgId: A, ourSku: 'MS-A', displayName: 'A', optionalSteps: ['mixing'] })
  await PlannerProduct.create({ orgId: B, ourSku: 'MS-B', displayName: 'B' })
  const u = await makeUser(A, { displayName: 'Ramesh', joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({ orgId: A, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
  return String(u.get('firebaseUid'))
}
const cell = (over: Record<string, unknown> = {}) => ({ ourSku: 'MS-A', step: 'filling_casing', date: today(), plannedUnits: 10, doneUnits: null, assignees: [], ...over })

test('auth + role gates', async () => {
  await setup()
  expectDenied(await anon().get('/api/planner'))
  const packer = as({ roles: ['packer'], orgId: A, uid: 'p' })
  expectDenied(await packer.get('/api/planner'))
  expectDenied(await packer.put('/api/planner/cells').send(cell()))
  expectDenied(await packer.post('/api/planner/cells/batch').send({ cells: [] }))
  expectDenied(await packer.patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: false }))
  expectDenied(await packer.get(`/api/planner/day-sheet?date=${today()}`))
  for (const role of ['plant_manager', 'ops_manager', 'supervisor']) {
    expect((await as({ roles: [role], orgId: A, uid: role }).get('/api/planner')).status).toBe(200)
  }
  expect((await sup().get('/api/planner?start=nope')).status).toBe(400)
})

test('PUT /cells: allowlist, tenant from token, validation codes', async () => {
  const ramesh = await setup()
  expect((await sup().put('/api/planner/cells').send(cell({ orgId: B, updatedBy: 'evil', assignees: [ramesh] }))).status).toBe(200)
  const saved = await PlanCell.findOne({ ourSku: 'MS-A' }).lean() as any
  expect(saved).toMatchObject({ orgId: A, updatedBy: 'sup', assignees: [ramesh] })
  expect((await sup().put('/api/planner/cells').send(cell({ ourSku: 'MS-B' }))).status).toBe(404)            // other org's product
  expect((await sup().put('/api/planner/cells').send(cell({ step: 'stickering' }))).status).toBe(409)
  expect((await sup().put('/api/planner/cells').send(cell({ date: shiftDate(today(), 1), doneUnits: 5 }))).body.error).toBe('done_in_future')
  expect((await sup().put('/api/planner/cells').send(cell({ assignees: ['stranger'] }))).body.error).toBe('unknown_assignee')
  expect((await sup().put('/api/planner/cells').send(cell({ plannedUnits: 'ten' }))).body.error).toBe('invalid_value')
  expect((await sup().put('/api/planner/cells').send({ ourSku: 'MS-A', step: 'dispatch', date: today() })).body.error).toBe('invalid_value') // planned + assignees required
})

test('POST /cells/batch: no actuals, size cap, partial success', async () => {
  await setup()
  const many = Array.from({ length: 501 }, (_, i) => ({ ourSku: 'MS-A', step: 'dispatch', date: shiftDate(today(), i % 7), plannedUnits: i }))
  expect((await sup().post('/api/planner/cells/batch').send({ cells: many })).body.error).toBe('too_many_cells')
  expect((await sup().post('/api/planner/cells/batch').send({ cells: [{ ...cell(), doneUnits: 3 }] })).body.error).toBe('invalid_value')
  expect((await sup().post('/api/planner/cells/batch').send({ cells: 'x' })).status).toBe(400)
  const r = await sup().post('/api/planner/cells/batch').send({ cells: [
    { ourSku: 'MS-A', step: 'dispatch', date: today(), plannedUnits: 5 },
    { ourSku: 'MS-A', step: 'stickering', date: today(), plannedUnits: 5 },
  ] })
  expect(r.status).toBe(200)
  expect(r.body).toEqual({ applied: 1, skipped: [{ index: 1, error: 'step_off' }] })
})

test('untick keeps past', async () => {
  await setup()
  const y = shiftDate(today(), -1), t = shiftDate(today(), 1)
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'mixing', date: y, plannedUnits: 10, doneUnits: 8, updatedBy: 's' })
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'mixing', date: t, plannedUnits: 10, updatedBy: 's' })
  const r = await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: false })
  expect(r.body).toEqual({ optionalSteps: [], removedCells: 1 })
  expect(await PlanCell.countDocuments({ orgId: A, step: 'mixing' })).toBe(1)
  expect((await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'dispatch', on: false })).status).toBe(400)
  expect((await sup().patch('/api/planner/products/MS-B/steps').send({ step: 'mixing', on: true })).status).toBe(404)
  expect((await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: true })).body.optionalSteps).toEqual(['mixing'])
})

test('my-day shows only the caller’s tasks; day-sheet needs a valid date', async () => {
  const ramesh = await setup()
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'dispatch', date: today(), plannedUnits: 40, assignees: [ramesh], updatedBy: 's' })
  const mine = await as({ roles: ['packer'], orgId: A, uid: ramesh }).get('/api/planner/my-day')
  expect(mine.status).toBe(200)
  expect(mine.body.tasks.map((t: any) => t.plannedUnits)).toEqual([40])
  const other = await as({ roles: ['packer'], orgId: A, uid: 'someone-else' }).get('/api/planner/my-day')
  expect(other.body.tasks).toEqual([])
  expect((await sup().get('/api/planner/day-sheet')).status).toBe(400)
  expect((await sup().get(`/api/planner/day-sheet?date=${today()}`)).body.people[0].name).toBe('Ramesh')
})
