import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'
import PlannerTeam from './models/PlannerTeam'
import PlanCell from './models/PlanCell'
import PlanTask from './models/PlanTask'
import RhythmSlot from './models/RhythmSlot'
import WorkerWage from './models/WorkerWage'
import { as, anon, expectDenied, makeUser } from './test/http'
import { buildPlanner, buildDaySheet } from './services/plannerBoard'
import { runFill } from './services/plannerFill'
import { applyPatches } from './services/plannerCells'

const ORG = 'planner-fill'
const NOW = new Date('2026-10-15T06:00:00Z')   // Thu 15 Oct, 11:30 IST
const THU = '2026-10-15', FRI = '2026-10-16'

async function worker(orgId: string, name: string, wage: Record<string, unknown> = {}) {
  const u = await makeUser(orgId, { displayName: name, joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({ orgId, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed', ...wage })
  return String(u.get('firebaseUid'))
}

// FirstClub orders MS-A in pouches, NOICE the same product on rolls; both due Sat 17 Oct.
async function seed() {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'FC', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'NOICE', clientSku: 'N1', ourSku: 'MS-A', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, status: 'confirmed', onRolls: true })
  const due = new Date('2026-10-17T07:30:00Z')
  await PoDraft.create({ orgId: ORG, clientName: 'FirstClub', clientGstin: 'FC', status: 'review', createdBy: 'seed', poNumber: 'FC-1', dispatchTargetDate: due, lines: [{ clientSku: 'S1', qty: 500, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }] })
  await PoDraft.create({ orgId: ORG, clientName: 'NOICE', clientGstin: 'NOICE', status: 'review', createdBy: 'seed', poNumber: 'NOI-1', dispatchTargetDate: due, lines: [{ clientSku: 'N1', qty: 300, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }] })
  const ramesh = await worker(ORG, 'Ramesh', { dailyHours: 6, weeklyOffDay: 5 }), bharat = await worker(ORG, 'Bharat')
  await buildPlanner(ORG, undefined, NOW)                    // creates the planner rows (MS-A and MS-A~roll)
  const team = await PlannerTeam.create({ orgId: ORG, name: 'Flours', members: [ramesh, bharat], hours: [8, 8, 8, 8, 8, 8, 8] })
  const fam = await PlannerFamily.create({ orgId: ORG, name: 'Flours', teamId: String(team._id), steps: ['stickering'], filling: 'ffs' })
  await PlannerProduct.updateMany({ orgId: ORG }, { $set: { familyId: String(fam._id) } })
  const famId = String(fam._id)
  // Thu: FFS 2 h (Ramesh); Thu: stickering 1 h (Bharat); Fri: stock count (Bharat)
  await RhythmSlot.create({ orgId: ORG, weekday: 4, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [ramesh], hours: 2, updatedBy: 'seed' })
  await RhythmSlot.create({ orgId: ORG, weekday: 4, kind: 'work', familyId: famId, step: 'stickering', how: 'hand', assignees: [bharat], hours: 1, updatedBy: 'seed' })
  await RhythmSlot.create({ orgId: ORG, weekday: 5, kind: 'routine', task: 'Stock count', assignees: [bharat], hours: 1, updatedBy: 'seed' })
  return { ramesh, bharat, famId }
}

test('fill: rolls row is separate and skips pouch prep; FFS hours, changeover; routine task; overflow with PO numbers', async () => {
  const { ramesh, bharat } = await seed()
  const rows = await PlannerProduct.find({ orgId: ORG }).sort({ ourSku: 1 }).lean() as any[]
  expect(rows.map(r => [r.ourSku, r.onRolls, r.displayName])).toEqual([['MS-A', false, 'Sharbati 1kg'], ['MS-A~roll', true, 'Sharbati 1kg · rolls']])

  const r = await runFill(ORG, 'sup', THU, NOW)
  // 2 h FFS: pouches first alphabetically (MS-A < MS-A~roll): 500 / 250 = 2 h → the whole slot; rolls overflow.
  const fill = await PlanCell.find({ orgId: ORG, step: 'filling_casing' }).lean() as any[]
  expect(fill.map(c => [c.ourSku, c.date, c.plannedUnits, c.source, c.assignees])).toEqual([['MS-A', THU, 500, 'rhythm', [ramesh]]])
  const stick = await PlanCell.find({ orgId: ORG, step: 'stickering' }).lean() as any[]
  expect(stick.map(c => [c.ourSku, c.date, c.plannedUnits])).toEqual([['MS-A', THU, 500]])   // 1 h × 500/h
  expect(r.overflow).toEqual([expect.objectContaining({ ourSku: 'MS-A~roll', units: 300, brand: 'Noice', poNumbers: ['NOI-1'], displayName: 'Sharbati 1kg · rolls' })])
  expect(await PlanTask.find({ orgId: ORG }).lean()).toEqual([expect.objectContaining({ date: FRI, task: 'Stock count', assignees: [bharat], source: 'rhythm' })])

  const board = await buildPlanner(ORG, THU, NOW)
  expect(board.hours.ffs.hours[0]).toBe(2)
  expect(board.hours.people.find(p => p.id === ramesh)!.hours[0]).toBe(2)
  // Capacity comes from HR: Ramesh works 6 h and is off on Fridays; Bharat has the 8 h default.
  expect(board.hours.people.find(p => p.id === ramesh)!.cap.slice(0, 2)).toEqual([6, 0])
  expect(board.hours.people.find(p => p.id === bharat)!.cap[0]).toBe(8)
  expect(board.hours.people.find(p => p.id === bharat)!.hours.slice(0, 2)).toEqual([1, 1])     // stickering Thu, stock count Fri
  expect(board.short).toEqual([expect.objectContaining({ ourSku: 'MS-A~roll', units: 300, poNumbers: ['NOI-1'] })])
  expect(board.products.find(p => p.ourSku === 'MS-A')!.sos[0].poNumbers).toEqual(['FC-1'])
  const sheet = await buildDaySheet(ORG, THU)
  expect(sheet.people.find(p => p.userId === ramesh)!.tasks[0]).toMatchObject({ step: 'filling_casing', plannedUnits: 500, hours: 2 })
})

test('refill replaces only the rhythm\'s cells; a hand edit is kept and counts as planned', async () => {
  const { ramesh } = await seed()
  await runFill(ORG, 'sup', THU, NOW)
  // Hand edit: 200 of the rolls on Thu, done by Ramesh.
  await applyPatches(ORG, 'sup', [{ ourSku: 'MS-A~roll', step: 'filling_casing', date: THU, plannedUnits: 200, assignees: [ramesh] }], NOW)
  const again = await runFill(ORG, 'sup', THU, NOW)
  const fill = await PlanCell.find({ orgId: ORG, step: 'filling_casing' }).sort({ ourSku: 1 }).lean() as any[]
  expect(fill.map(c => [c.ourSku, c.plannedUnits, c.source ?? null])).toEqual([['MS-A', 500, 'rhythm'], ['MS-A~roll', 200, null]])
  expect(again.overflow.find(o => o.ourSku === 'MS-A~roll')!.units).toBe(100)      // 300 − 200 planned by hand
  expect(await PlanTask.countDocuments({ orgId: ORG })).toBe(1)                     // routine task replaced, not doubled
})

test('routes: role gates, allowlists, roll twin follows its family, machine must match the family', async () => {
  const { famId } = await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const packer = as({ roles: ['packer'], orgId: ORG, uid: 'p' })
  expectDenied(await anon().get('/api/planner/setup'))
  expectDenied(await packer.get('/api/planner/setup'))
  expectDenied(await packer.post('/api/planner/fill').send({ start: THU }))
  expectDenied(await packer.post('/api/planner/rhythm').send({}))

  const setup = await sup.get('/api/planner/setup')
  expect(setup.status).toBe(200)
  expect(setup.body.families[0]).toMatchObject({ name: 'Flours', filling: 'ffs' })
  expect(setup.body.rhythm).toHaveLength(3)

  // Small-machine filling on an FFS family is refused; FFS is fine; a step the family does not do is refused.
  const slot = { weekday: 1, kind: 'work', familyId: famId, step: 'filling_casing', assignees: [], hours: 4 }
  expect((await sup.post('/api/planner/rhythm').send({ ...slot, how: 'small' })).status).toBe(400)
  expect((await sup.post('/api/planner/rhythm').send({ ...slot, step: 'mixing' })).status).toBe(400)
  const ok = await sup.post('/api/planner/rhythm').send({ ...slot, how: 'ffs', orgId: 'evil', updatedBy: 'evil' })
  expect(ok.status).toBe(200)
  expect(await RhythmSlot.findById(ok.body.id).lean()).toMatchObject({ orgId: ORG, updatedBy: 'sup' })

  // Moving MS-A out of the family takes MS-A~roll with it.
  expect((await sup.put('/api/planner/products/MS-A/family').send({ familyId: null })).status).toBe(200)
  expect(await PlannerProduct.countDocuments({ orgId: ORG, familyId: null })).toBe(2)

  // Another org cannot touch this org's family.
  const other = as({ roles: ['supervisor'], orgId: 'someone-else', uid: 'x' })
  expect((await other.put(`/api/planner/families/${famId}`).send({ name: 'X', teamId: null, steps: [], filling: 'hand', rates: { stickering: 1, batch_coding: 1, grinding: 1, mixing: 1, hand_filling: 1 }, buyers: { raw: null, pack: null } })).status).toBe(404)

  // Material box: tick raises one order task for the window; untick removes it.
  const fam = await PlannerFamily.findById(famId)
  fam!.set('buyers', { raw: null, pack: 'name:Laxmi' }); await fam!.save()
  const tick = await sup.post(`/api/planner/families/${famId}/material`).send({ material: 'pack', start: THU, on: true, what: 'pouches' })
  expect(tick.body.task).toMatchObject({ kind: 'order', task: 'ORDER pouches for Flours', assignees: ['name:Laxmi'], forStart: THU })
  await sup.post(`/api/planner/families/${famId}/material`).send({ material: 'pack', start: THU, on: true })
  expect(await PlanTask.countDocuments({ orgId: ORG, kind: 'order' })).toBe(1)
  await sup.post(`/api/planner/families/${famId}/material`).send({ material: 'pack', start: THU, on: false })
  expect(await PlanTask.countDocuments({ orgId: ORG, kind: 'order' })).toBe(0)
})

test('buffers are per team; the old org-wide buffer carries to its team until a team is saved', async () => {
  await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const [flours] = await PlannerTeam.find({ orgId: ORG }).lean() as any[]
  const PlannerSettings = (await import('./models/PlannerSettings')).default
  await PlannerSettings.updateOne({ orgId: ORG }, { $set: { buffer: { teamId: String(flours._id), weekday: 2, hours: 4 } } }, { upsert: true })
  expect((await buildPlanner(ORG, THU, NOW)).buffers).toEqual([{ teamId: String(flours._id), weekday: 2, hours: 4 }])
  const small = await sup.post('/api/planner/teams').send({ name: 'Small', members: [], hours: [0, 8, 8, 8, 8, 8, 8], buffer: { weekday: 6, hours: 3 } })
  expect(small.status).toBe(200)
  // Saving a team retires the old single buffer: only teams' own buffers count now.
  expect((await buildPlanner(ORG, THU, NOW)).buffers).toEqual([{ teamId: small.body.id, weekday: 6, hours: 3 }])
  expect((await sup.post('/api/planner/teams').send({ name: 'Bad', members: [], hours: [0, 8, 8, 8, 8, 8, 8], buffer: { weekday: 9, hours: 3 } })).status).toBe(400)
})

test('packing per client: setup lists it; the planner route flips it like SKU Catalog does', async () => {
  await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const setup = await sup.get('/api/planner/setup')
  const a = setup.body.products.find((p: any) => p.ourSku === 'MS-A')
  expect(a.packing.map((x: any) => [x.clientGstin, x.onRolls])).toEqual([['FC', false], ['NOICE', true]])
  expect((await sup.put('/api/planner/products/MS-A/packing').send({ clientGstin: 'FC', onRolls: true })).status).toBe(200)
  expect(await ClientSkuMapping.countDocuments({ orgId: ORG, onRolls: true })).toBe(2)
  expect((await sup.put('/api/planner/products/MS-A/packing').send({ clientGstin: 'NOPE', onRolls: true })).status).toBe(404)
  expectDenied(await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).put('/api/planner/products/MS-A/packing').send({ clientGstin: 'FC', onRolls: false }))
})

test('rhythm copy-day: adds by default, replace clears the targets first', async () => {
  await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  // Thu (4) has 2 slots from the seed; Fri (5) has the stock count.
  expect((await sup.post('/api/planner/rhythm/copy-day').send({ from: 4, to: [5, 6], replace: false })).body.copied).toBe(4)
  expect(await RhythmSlot.countDocuments({ orgId: ORG, weekday: 5 })).toBe(3)
  expect((await sup.post('/api/planner/rhythm/copy-day').send({ from: 4, to: [5], replace: true })).body.copied).toBe(2)
  expect(await RhythmSlot.countDocuments({ orgId: ORG, weekday: 5 })).toBe(2)
  expect((await sup.post('/api/planner/rhythm/copy-day').send({ from: 4, to: [4], replace: false })).status).toBe(400)
  expectDenied(await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).post('/api/planner/rhythm/copy-day').send({ from: 4, to: [5], replace: false }))
})

test('rhythm batch paste + multi-delete, tenant-scoped', async () => {
  const { famId } = await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const slot = { weekday: 0, kind: 'work', familyId: famId, step: 'filling_casing', how: 'ffs', assignees: [], hours: 3 }
  const made = await sup.post('/api/planner/rhythm/batch').send({ slots: [slot, { ...slot, weekday: 1 }] })
  expect(made.body.slots.map((s: any) => s.weekday)).toEqual([0, 1])
  expect((await sup.post('/api/planner/rhythm/batch').send({ slots: [{ ...slot, how: 'small' }] })).status).toBe(400)
  const other = as({ roles: ['supervisor'], orgId: 'someone-else', uid: 'x' })
  expect((await other.post('/api/planner/rhythm/delete').send({ ids: [made.body.slots[0].id] })).body.deleted).toEqual([])
  const del = await sup.post('/api/planner/rhythm/delete').send({ ids: made.body.slots.map((s: any) => s.id) })
  expect(del.body.deleted).toHaveLength(2)
  expect(await RhythmSlot.countDocuments({ orgId: ORG, weekday: { $in: [0, 1] } })).toBe(0)
})

test('family order: ↑ / ↓ sets sort, setup returns families in that order', async () => {
  const { famId } = await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const b = await PlannerFamily.create({ orgId: ORG, name: 'A first', steps: [], filling: 'hand' })
  expect((await sup.get('/api/planner/setup')).body.families.map((f: any) => f.name)).toEqual(['A first', 'Flours'])
  expect((await sup.post('/api/planner/families/order').send({ ids: [famId, String(b._id)] })).status).toBe(200)
  expect((await sup.get('/api/planner/setup')).body.families.map((f: any) => f.name)).toEqual(['Flours', 'A first'])
})

test('family speeds may be below 1 (grinding 0.5 kg/h) but not 0', async () => {
  const { famId } = await seed()
  const sup = as({ roles: ['supervisor'], orgId: ORG, uid: 'sup' })
  const body = (grinding: number) => ({ name: 'Flours', teamId: null, steps: ['grinding'], filling: 'ffs', rates: { stickering: 500, batch_coding: 800, grinding, mixing: 200, hand_filling: 120 }, buyers: { raw: null, pack: null } })
  expect((await sup.put(`/api/planner/families/${famId}`).send(body(0.5))).body.rates.grinding).toBe(0.5)
  expect((await sup.put(`/api/planner/families/${famId}`).send(body(0))).status).toBe(400)
})
