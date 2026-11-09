import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'
import PlannerTeam from './models/PlannerTeam'
import PlanCell from './models/PlanCell'
import PlanTask from './models/PlanTask'
import PlanCrew from './models/PlanCrew'
import WorkerWage from './models/WorkerWage'
import { makeUser, as } from './test/http'
import { buildPlanner } from './services/plannerBoard'
import { planWeek } from './services/plannerLikeLastWeek'
import { saveCrews } from './services/plannerCrews'
import RhythmSlot from './models/RhythmSlot'

const ORG = 'planner-plan-week'
const NOW = new Date('2026-10-15T06:00:00Z')   // Thu 15 Oct, 11:30 IST
const THU = '2026-10-15', FRI = '2026-10-16', LAST_THU = '2026-10-08', LAST_FRI = '2026-10-09'

async function worker(name: string, wage: Record<string, unknown> = {}) {
  const u = await makeUser(ORG, { displayName: name, joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({ orgId: ORG, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed', ...wage })
  return String(u.get('firebaseUid'))
}

// FirstClub orders 2,000 of MS-A (pouches) and NOICE 300 on rolls, both due Sat 17. Last Thursday Ramesh ran the FFS
// on MS-A and Bharat stickered it; last Friday Bharat did the stock count. Ramesh works 6 h and is off on Fridays.
async function seed() {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'FC', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'NOICE', clientSku: 'N1', ourSku: 'MS-A', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed', onRolls: true })
  const due = new Date('2026-10-17T07:30:00Z')
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: 'FC', status: 'review', createdBy: 'seed', poNumber: 'FC-1', dispatchTargetDate: due, lines: [{ clientSku: 'S1', qty: 2000, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }] })
  await PoDraft.create({ orgId: ORG, clientName: 'NOICE', clientGstin: 'NOICE', status: 'review', createdBy: 'seed', poNumber: 'NOI-1', dispatchTargetDate: due, lines: [{ clientSku: 'N1', qty: 300, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }] })
  const ramesh = await worker('Ramesh', { dailyHours: 6, weeklyOffDay: 5 }), bharat = await worker('Bharat')
  await buildPlanner(ORG, undefined, NOW)
  const team = await PlannerTeam.create({ orgId: ORG, name: 'Flours', members: [ramesh, bharat], hours: [8, 8, 8, 8, 8, 8, 8] })
  const fam = await PlannerFamily.create({ orgId: ORG, name: 'Flours', teamId: String(team._id), steps: ['stickering'], filling: 'ffs' })
  await PlannerProduct.updateMany({ orgId: ORG }, { $set: { familyId: String(fam._id) } })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: LAST_THU, plannedUnits: 500, doneUnits: 500, assignees: [ramesh], updatedBy: 'seed' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'stickering', date: LAST_THU, plannedUnits: 500, doneUnits: 500, assignees: [bharat], updatedBy: 'seed' })
  await PlanTask.create({ orgId: ORG, date: LAST_FRI, kind: 'routine', task: 'Stock count', assignees: [bharat], hours: 1, updatedBy: 'seed' })
  return { ramesh, bharat }
}

test('plan like last week: same crews, order quantities, then as much overtime as it takes; preview writes nothing', async () => {
  const { ramesh, bharat } = await seed()
  // Thu: Ramesh's whole day was FFS → a 6 h FFS slot = 1,500 of MS-A at 250/h; the other 500 (2 h) and the 300 on
  // rolls go on him too, as overtime — hours are unlimited, nothing is left off (Fri he is off).
  const preview = await planWeek(ORG, 'sup', THU, NOW, true)
  expect(await PlanCell.countDocuments({ orgId: ORG, date: { $gte: THU } })).toBe(0)
  expect(preview).toMatchObject({ from: LAST_THU, crews: 2, tasks: 1, prepCrews: 1 })   // the stock count; Thursday's Stickering is a crew
  expect(preview.ot).toEqual([expect.objectContaining({ person: ramesh, date: THU, cap: 6 })])
  expect(preview.ot[0].hours).toBeGreaterThan(2)
  expect(preview.uncovered).toEqual([])
  expect(preview.offDay).toEqual([])

  const done = await planWeek(ORG, 'sup', THU, NOW, false)
  expect(done.cells).toBe(preview.cells)
  const fill = await PlanCell.find({ orgId: ORG, date: THU, step: 'filling_casing' }).lean() as any[]
  expect(fill.map(c => [c.ourSku, c.plannedUnits, c.assignees, c.source]).sort()).toEqual([['MS-A', 2000, [ramesh], 'auto'], ['MS-A~roll', 300, [ramesh], 'auto']])
  // Stickering sets only the day's Who row (stage 4): no line per product and no counted task; the counts are the Work tab's.
  expect(await PlanCell.countDocuments({ orgId: ORG, step: 'stickering', date: { $gte: THU } })).toBe(0)
  expect(await PlanTask.countDocuments({ orgId: ORG, date: THU, task: 'Stickering' })).toBe(0)
  expect(await PlanCrew.findOne({ orgId: ORG, sectionKey: 'stickering', date: THU }).lean()).toMatchObject({ assignees: [bharat], source: 'auto' })
  expect(await PlanTask.find({ orgId: ORG, date: FRI }).lean()).toEqual([expect.objectContaining({ task: 'Stock count', assignees: [bharat], source: 'auto' })])

  // Again: its own output is replaced, the copied task is not doubled, a hand edit is kept.
  await PlanCell.updateOne({ orgId: ORG, date: THU, step: 'filling_casing', ourSku: 'MS-A' }, { $set: { plannedUnits: 100 }, $unset: { source: 1 } })
  await planWeek(ORG, 'sup', THU, NOW, false)
  expect(await PlanTask.countDocuments({ orgId: ORG, date: FRI })).toBe(1)
  expect(await PlanCrew.countDocuments({ orgId: ORG, sectionKey: 'stickering', date: THU })).toBe(1)
  expect(await PlanCell.findOne({ orgId: ORG, date: THU, step: 'filling_casing', ourSku: 'MS-A' }).lean()).toMatchObject({ plannedUnits: 100 })
})




test('route: planner editors only; apply and from are checked', async () => {
  await connectDB()
  const r = await as({ roles: ['miller'], orgId: ORG, uid: 'm' }).post('/api/planner/plan-week').send({ start: THU, apply: false, from: 'last_week' })
  expect(r.status).toBe(403)
  const pm = as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
  expect((await pm.post('/api/planner/plan-week').send({ start: THU, from: 'last_week' })).status).toBe(400)
  expect((await pm.post('/api/planner/plan-week').send({ start: THU, apply: false, from: 'copy' })).status).toBe(400)
  // hr works the planner too (2026-10-21), and can read the POs in the plan.
  const hr = as({ roles: ['hr'], orgId: ORG, uid: 'hr' })
  expect((await hr.post('/api/planner/plan-week').send({ start: THU, apply: false, from: 'last_week' })).status).toBe(200)
  expect((await hr.get('/api/challans/open-pos')).status).toBe(200)
})

test('pouch prep target: every pouch except NOICE (rolls) and Sharbati 5 kg', async () => {
  const { needsPouchPrep } = await import('./services/plannerMath')
  expect(needsPouchPrep({ ourSku: 'MS-A', displayName: 'Sharbati Atta', packSizeGrams: 1000 })).toBe(true)
  expect(needsPouchPrep({ ourSku: 'MS-A~roll', displayName: 'Sharbati Atta', packSizeGrams: 1000 })).toBe(false)
  expect(needsPouchPrep({ ourSku: 'MS-B', displayName: 'Jowar Flour', packSizeGrams: 1000, onRolls: true })).toBe(false)
  expect(needsPouchPrep({ ourSku: 'MS-S5', displayName: 'Sharbati Atta', packSizeGrams: 5000 })).toBe(false)
  expect(needsPouchPrep({ ourSku: 'MS-K5', displayName: 'Khapli Wheat Atta', packSizeGrams: 5000 })).toBe(true)
})

test('a counted task takes an actual like a line; a replan keeps it once counted', async () => {
  const { bharat } = await seed()
  // Made by an earlier Plan the week, before stickering became a crew.
  const t = await PlanTask.create({ orgId: ORG, date: THU, kind: 'routine', task: 'Stickering', assignees: [bharat], hours: 2, units: 2000, source: 'auto', updatedBy: 'seed' })
  const pm = as({ roles: ['plant_manager'], orgId: ORG, uid: 'pm' })
  const r = await pm.patch(`/api/planner/tasks/${t._id}/count`).send({ doneUnits: 1500 })
  expect(r.status).toBe(200)
  expect(r.body).toMatchObject({ units: 2000, doneUnits: 1500, done: true, assignees: [bharat] })
  await planWeek(ORG, 'sup', THU, NOW, false)
  expect((await PlanTask.find({ orgId: ORG, date: THU, task: 'Stickering' }).lean() as any[]).map(x => x.doneUnits)).toEqual([1500])
  expect((await pm.patch(`/api/planner/tasks/${t._id}/count`).send({ doneUnits: -1 })).status).toBe(400)
})

// ---- from the rhythm = a straight copy (Tahsin 2026-10-21) --------------------------------------------------------
test('from the rhythm: each slot copied onto its day with its people; the week\'s total split by hours × people', async () => {
  const { ramesh, bharat } = await seed()
  const famId = String((await PlannerProduct.findOne({ orgId: ORG, ourSku: 'MS-A' }).lean() as any).familyId)
  // Thu: 5 h × 2 people = 10, Fri: 2 h × 1 = 2 → MS-A's 2,000 splits 1,667 / 333; no capacity check, no overtime pass.
  await RhythmSlot.create({ orgId: ORG, weekday: 4, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [ramesh, bharat], hours: 5, updatedBy: 'seed' })
  await RhythmSlot.create({ orgId: ORG, weekday: 5, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [bharat], hours: 2, updatedBy: 'seed' })
  await RhythmSlot.create({ orgId: ORG, weekday: 5, kind: 'routine', task: 'Clean the FFS', assignees: [bharat], hours: 1, updatedBy: 'seed' })
  const r = await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  const fill = async (date: string, sku: string) => (await PlanCell.findOne({ orgId: ORG, date, step: 'filling_casing', ourSku: sku }).lean() as any)
  expect(await fill(THU, 'MS-A')).toMatchObject({ plannedUnits: 1667, assignees: [ramesh, bharat], source: 'rhythm' })
  expect(await fill(FRI, 'MS-A')).toMatchObject({ plannedUnits: 333, assignees: [bharat] })
  expect((await fill(THU, 'MS-A~roll')).plannedUnits + (await fill(FRI, 'MS-A~roll')).plannedUnits).toBe(300)
  expect(r.atRisk).toEqual([])   // all filled before Saturday
  expect((await PlanTask.find({ orgId: ORG, date: FRI }).lean() as any[]).map(t => [t.task, t.source])).toEqual([['Clean the FFS', 'rhythm']])
})

test('from the rhythm: a slot runs only its pack sizes; nothing is planned where the rhythm has no slot — those POs are at risk', async () => {
  const { ramesh } = await seed()
  const famId = String((await PlannerProduct.findOne({ orgId: ORG, ourSku: 'MS-A' }).lean() as any).familyId)
  await RhythmSlot.create({ orgId: ORG, weekday: 4, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [ramesh], hours: 3, packSizes: [500], updatedBy: 'seed' })
  const r = await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  expect(await PlanCell.countDocuments({ orgId: ORG, step: 'filling_casing', date: { $gte: THU } })).toBe(0)   // 1 kg ≠ 500 g
  expect(r.atRisk).toEqual(expect.arrayContaining([expect.objectContaining({ ourSku: 'MS-A', due: '2026-10-17', short: 2000, brand: 'FirstClub', poNumbers: ['FC-1'] })]))
  expect(await PlanCell.findOne({ orgId: ORG, date: '2026-10-17', step: 'dispatch', ourSku: 'MS-A' }).lean()).toMatchObject({ plannedUnits: 2000 })
})

test('from the rhythm: stickering sets the day\'s Who row from its slot; a crew set by hand is kept', async () => {
  const { bharat } = await seed()
  const famId = String((await PlannerProduct.findOne({ orgId: ORG, ourSku: 'MS-A' }).lean() as any).familyId)
  await RhythmSlot.create({ orgId: ORG, weekday: 4, kind: 'work', familyId: famId, step: 'stickering', how: 'hand', assignees: [bharat], hours: 2, updatedBy: 'seed' })
  await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  expect(await PlanCrew.findOne({ orgId: ORG, sectionKey: 'stickering', date: THU }).lean()).toMatchObject({ assignees: [bharat], source: 'rhythm' })
  expect(await PlanTask.countDocuments({ orgId: ORG, date: THU })).toBe(0)
  // A stickering line typed on the Work tab takes the crew; a crew changed by hand survives the next replan.
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'stickering', date: FRI, plannedUnits: 400, assignees: [], updatedBy: 'hand' })
  await RhythmSlot.create({ orgId: ORG, weekday: 5, kind: 'work', familyId: famId, step: 'stickering', how: 'hand', assignees: [bharat], hours: 2, updatedBy: 'seed' })
  await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  expect((await PlanCell.findOne({ orgId: ORG, ourSku: 'MS-A', step: 'stickering', date: FRI }).lean() as any).assignees).toEqual([bharat])
  await saveCrews(ORG, 'pm', 'stickering', [{ date: FRI, assignees: ['name:Ravi'] }])   // as the Who row saves (the route checks the real clock)
  await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  expect(await PlanCrew.findOne({ orgId: ORG, sectionKey: 'stickering', date: FRI }).lean()).toMatchObject({ assignees: ['name:Ravi'] })
  expect((await PlanCrew.findOne({ orgId: ORG, sectionKey: 'stickering', date: FRI }).lean() as any).source).toBeUndefined()
})

test('the at-risk mark is worked out from the plan as it stands: it goes when an edit covers the order', async () => {
  const { ramesh } = await seed()
  const famId = String((await PlannerProduct.findOne({ orgId: ORG, ourSku: 'MS-A' }).lean() as any).familyId)
  // Only a Sunday slot: after Saturday's orders, so they are at risk.
  await RhythmSlot.create({ orgId: ORG, weekday: 0, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [ramesh], hours: 3, updatedBy: 'seed' })
  await planWeek(ORG, 'sup', THU, NOW, false, 'rhythm')
  const chip = async () => ((await buildPlanner(ORG, THU, NOW)).products.find((x: any) => x.ourSku === 'MS-A') as any).sos[0]
  expect(await chip()).toMatchObject({ target: '2026-10-17', atRisk: true })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: FRI, plannedUnits: 2000, assignees: [ramesh], updatedBy: 'hand' })
  expect(await chip()).toMatchObject({ atRisk: false })
})
