import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'
import PlannerTeam from './models/PlannerTeam'
import PlanCell from './models/PlanCell'
import PlanCrew from './models/PlanCrew'
import WorkerWage from './models/WorkerWage'
import { as, makeUser } from './test/http'

// The Work tab's Who row (stage 3). The route refuses past days on the real clock, so these are the next three IST days.
const istDayFromNow = (n: number) => new Date(Date.now() + 5.5 * 3600_000 + n * 86400_000).toISOString().slice(0, 10)
const D1 = istDayFromNow(1), D2 = istDayFromNow(2), D3 = istDayFromNow(3)
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay()

async function setup(org: string) {
  await connectDB()
  const ffs = await PlannerFamily.create({ orgId: org, name: 'Flour', filling: 'ffs', steps: ['stickering'] })
  await PlannerProduct.create({ orgId: org, ourSku: 'MS-HAND', displayName: 'Hand' })
  await PlannerProduct.create({ orgId: org, ourSku: 'MS-FFS', displayName: 'Ffs', familyId: String(ffs._id) })
  const mk = async (name: string, weeklyOffDay?: number) => {
    const u = await makeUser(org, { displayName: name, joinedOn: new Date('2026-01-01') })
    await WorkerWage.create({ orgId: org, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed', ...(weeklyOffDay != null ? { weeklyOffDay } : {}) })
    return String(u.get('firebaseUid'))
  }
  const pm = as({ roles: ['plant_manager'], orgId: org, uid: 'pm' })
  return { pm, a: await mk('Asha', weekday(D2)), b: await mk('Bina') }
}
const cell = (org: string, ourSku: string, step: string, date: string) => PlanCell.findOne({ orgId: org, ourSku, step: step as any, date }).lean() as Promise<any>

test('a crew is copied onto its section only, and a cell made later takes it', async () => {
  const org = 'crews-copy'
  const { pm, a, b } = await setup(org)
  await PlanCell.create({ orgId: org, ourSku: 'MS-HAND', step: 'filling_casing', date: D1, plannedUnits: 100, updatedBy: 'x' })
  await PlanCell.create({ orgId: org, ourSku: 'MS-FFS', step: 'filling_casing', date: D1, plannedUnits: 500, assignees: [b], updatedBy: 'x' })
  // Split by person: keeps its own people.
  await PlanCell.create({ orgId: org, ourSku: 'MS-HAND', step: 'filling_casing', date: D2, plannedUnits: 40, assignees: [a, b],
    shares: [{ person: a, plannedUnits: 20 }, { person: b, plannedUnits: 20 }], updatedBy: 'x' })

  const r = await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D1, D2], assignees: [a, 'name:  Ravi  '] })
  expect(r.status).toBe(200)
  expect((await cell(org, 'MS-HAND', 'filling_casing', D1)).assignees).toEqual([a, 'name:Ravi'])
  expect((await cell(org, 'MS-FFS', 'filling_casing', D1)).assignees).toEqual([b])          // FFS is another section
  expect((await cell(org, 'MS-HAND', 'filling_casing', D2)).assignees).toEqual([a, b])      // split cell untouched

  const got = await pm.get(`/api/planner/crews?start=${D1}`)
  expect(got.body).toEqual(expect.arrayContaining([{ section: 'hand', date: D1, assignees: [a, 'name:Ravi'] }]))

  // A new hand-filling cell on D1 with nobody on it takes the crew; one with people named keeps them.
  expect((await pm.post('/api/planner/cells/batch').send({ cells: [{ ourSku: 'MS-HAND', step: 'filling_casing', date: D3, plannedUnits: 5 }] })).status).toBe(200)
  await pm.put('/api/planner/crews').send({ section: 'ffs', dates: [D3], assignees: [b] })
  await pm.post('/api/planner/cells/batch').send({ cells: [{ ourSku: 'MS-FFS', step: 'filling_casing', date: D3, plannedUnits: 50 }] })
  expect((await cell(org, 'MS-FFS', 'filling_casing', D3)).assignees).toEqual([b])
  expect((await cell(org, 'MS-HAND', 'filling_casing', D3)).assignees).toEqual([])           // no hand crew that day

  // Clearing the crew empties the cells' people; a cell that held only people goes.
  await PlanCell.create({ orgId: org, ourSku: 'MS-FFS', step: 'stickering', date: D1, plannedUnits: 0, assignees: [a], updatedBy: 'x' })
  await pm.put('/api/planner/crews').send({ section: 'stickering', dates: [D1], assignees: [] })
  expect(await cell(org, 'MS-FFS', 'stickering', D1)).toBeNull()
  expect(await PlanCrew.findOne({ orgId: org, sectionKey: 'stickering', date: D1 })).toBeNull()
})

test('Same all week leaves employees off on their HR weekly off day; one day must be a working day', async () => {
  const org = 'crews-week'
  const { pm, a, b } = await setup(org)
  const r = await pm.put('/api/planner/crews').send({ section: 'mixing', dates: [D1, D2, D3], assignees: [a, b, 'name:Ravi'], skipOffs: true })
  expect(r.status).toBe(200)
  expect(r.body.days).toEqual([
    { date: D1, assignees: [a, b, 'name:Ravi'] },
    { date: D2, assignees: [b, 'name:Ravi'] },        // Asha's weekly off
    { date: D3, assignees: [a, b, 'name:Ravi'] },
  ])
  // Without skipOffs, a person is kept on every day.
  const plain = await pm.put('/api/planner/crews').send({ section: 'mixing', dates: [D2], assignees: [a] })
  expect(plain.body.days).toEqual([{ date: D2, assignees: [a] }])
})

test('crew validation: editors only, today or later, known employees, real sections', async () => {
  const org = 'crews-valid'
  const { pm, a } = await setup(org)
  const packer = as({ roles: ['packer'], orgId: org, uid: 'p' })
  expect((await packer.put('/api/planner/crews').send({ section: 'hand', dates: [D1], assignees: [a] })).status).toBe(403)
  expect((await pm.put('/api/planner/crews').send({ section: 'dispatch', dates: [D1], assignees: [a] })).status).toBe(400)
  expect((await pm.put('/api/planner/crews').send({ section: 'hand', dates: [], assignees: [a] })).status).toBe(400)
  expect((await pm.put('/api/planner/crews').send({ section: 'hand', dates: ['2026-01-05'], assignees: [a] })).body).toEqual({ error: 'past_day' })
  expect((await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D1], assignees: ['uid-stranger'] })).body).toEqual({ error: 'unknown_assignee' })
  // Another org's crew is invisible.
  await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D1], assignees: [a] })
  expect((await as({ roles: ['plant_manager'], orgId: 'other', uid: 'x' }).get(`/api/planner/crews?start=${D1}`)).body).toEqual([])
})

test('names: rename rewrites every day and merges; remove takes a name off suggestions only', async () => {
  const org = 'crews-names'
  const { pm, a } = await setup(org)
  await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D1], assignees: ['name:Ravee', a] })
  await PlanCell.create({ orgId: org, ourSku: 'MS-HAND', step: 'filling_casing', date: '2026-11-01', plannedUnits: 10, assignees: ['name:Ravee', 'name:Ravi'],
    shares: [{ person: 'name:Ravee', plannedUnits: 4, doneUnits: 3 }, { person: 'name:Ravi', plannedUnits: 6, doneUnits: null }], updatedBy: 'x' })
  await PlannerTeam.create({ orgId: org, name: 'Hand', members: ['name:Ravee'] })

  const sup = as({ roles: ['supervisor'], orgId: org, uid: 's' })
  expect((await sup.post('/api/planner/names/rename').send({ from: 'name:Ravee', to: 'Ravi' })).status).toBe(403)
  expect((await pm.post('/api/planner/names/rename').send({ from: 'name:Ravee', to: 'Asha' })).body).toEqual({ error: 'name_is_employee' })
  const r = await pm.post('/api/planner/names/rename').send({ from: 'name:Ravee', to: ' Ravi ' })
  expect(r.status).toBe(200)
  expect((await PlanCrew.findOne({ orgId: org, sectionKey: 'hand', date: D1 }).lean() as any).assignees).toEqual(['name:Ravi', a])
  const past = await cell(org, 'MS-HAND', 'filling_casing', '2026-11-01')
  expect(past.assignees).toEqual(['name:Ravi'])
  expect(past.shares).toEqual([{ person: 'name:Ravi', plannedUnits: 10, doneUnits: 3 }])
  expect((await PlannerTeam.findOne({ orgId: org }).lean() as any).members).toEqual(['name:Ravi'])

  expect((await pm.get('/api/planner/names')).body.guests).toEqual(['name:Ravi'])
  expect((await pm.post('/api/planner/names/remove').send({ name: 'name:Ravi', removed: true })).status).toBe(200)
  const names = (await pm.get('/api/planner/names')).body
  expect(names).toMatchObject({ guests: [], removed: ['name:Ravi'], canManage: true })
  expect((await PlanCrew.findOne({ orgId: org, sectionKey: 'hand', date: D1 }).lean() as any).assignees).toEqual(['name:Ravi', a])   // days keep it
  // Putting the name on a crew again brings it back.
  await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D2], assignees: ['name:Ravi'] })
  expect((await pm.get('/api/planner/names')).body.removed).toEqual([])
})

test('worker views: lines grouped by section with the crew; hand work shows an even share, a machine none', async () => {
  const org = 'crews-day'
  const { pm, a, b } = await setup(org)
  await PlanCell.create({ orgId: org, ourSku: 'MS-HAND', step: 'filling_casing', date: D1, plannedUnits: 611, updatedBy: 'x' })
  await PlanCell.create({ orgId: org, ourSku: 'MS-FFS', step: 'filling_casing', date: D1, plannedUnits: 900, updatedBy: 'x' })
  await pm.put('/api/planner/crews').send({ section: 'hand', dates: [D1], assignees: [a, b] })
  await pm.put('/api/planner/crews').send({ section: 'ffs', dates: [D1], assignees: [b] })

  const sheet = (await pm.get(`/api/planner/day-sheet?date=${D1}`)).body
  const asha = sheet.people.find((p: any) => p.userId === a), bina = sheet.people.find((p: any) => p.userId === b)
  // The odd pack goes to the first name; the count stays the crew's.
  expect(asha.tasks).toEqual([expect.objectContaining({ ourSku: 'MS-HAND', section: 'hand', plannedUnits: 611, share: 306, with: [] })])
  expect(asha.crews).toEqual([{ section: 'hand', people: ['Asha', 'Bina'] }])
  // Work tab order: the FFS before hand filling; the machine's crew shares one count.
  expect(bina.tasks.map((t: any) => [t.section, t.share])).toEqual([['ffs', null], ['hand', 305]])
  expect(bina.crews.map((c: any) => c.section)).toEqual(['ffs', 'hand'])

  // A worker's own day carries the same.
  const me = await as({ roles: ['packer'], orgId: org, uid: b }).get(`/api/planner/my-day?date=${D1}`)
  expect(me.body.crews).toEqual([{ section: 'ffs', people: ['Bina'] }, { section: 'hand', people: ['Asha', 'Bina'] }])
})
