import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import { makeUser } from './test/http'
import { buildPlanner, buildDaySheet, plannerToday } from './services/plannerBoard'
import { applyPatches } from './services/plannerCells'

const ORG = 'planner-board'
const NOW = new Date('2026-10-15T06:00:00Z')   // 11:30 IST, Thu 15 Oct

async function worker(name: string) {
  const u = await makeUser(ORG, { displayName: name, joinedOn: new Date('2026-01-01') })
  // Copy any further required WorkerWage fields from test-employee-master.ts if this create fails validation.
  await WorkerWage.create({ orgId: ORG, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
  return String(u.get('firebaseUid'))
}
async function seed() {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-1',
    dispatchTargetDate: new Date('2026-10-16T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 100, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const ramesh = await worker('Ramesh'); const sunita = await worker('Sunita')
  return { ramesh, sunita }
}

test('builds rows with coverage, kg, people', async () => {
  const { ramesh } = await seed()
  const r1 = await buildPlanner(ORG, undefined, NOW)
  expect(r1.today).toBe('2026-10-15')
  expect(r1.dates).toHaveLength(7)
  expect(r1.people.map(p => p.name)).toEqual(['Ramesh', 'Sunita'])
  const p = r1.products[0]
  expect(p).toMatchObject({ ourSku: 'MS-A', displayName: 'Sharbati Atta 1kg', inCatalog: true, requiredUnits: 100, requiredKg: 100, firstTarget: '2026-10-16', lastTarget: '2026-10-16', behind: false })
  expect(p.steps.map(s => [s.step, s.on])).toEqual([['stickering', false], ['batch_coding', false], ['grinding', false], ['mixing', false], ['making', false], ['filling_casing', true], ['dispatch', true]])
  expect(p.shortSteps).toEqual(['filling_casing', 'dispatch'])

  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 100, assignees: [ramesh], updatedBy: 'mgr' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-16', plannedUnits: 100, assignees: [], updatedBy: 'mgr' })
  await PlannerProduct.updateOne({ orgId: ORG, ourSku: 'MS-A' }, { optionalSteps: ['mixing'] })
  const r2 = await buildPlanner(ORG, undefined, NOW)
  expect(r2.products[0].shortSteps).toEqual(['mixing'])
  expect(r2.products[0].steps.find(s => s.step === 'filling_casing')!.cells).toMatchObject([{ date: '2026-10-15', plannedUnits: 100, doneUnits: null, assignees: [ramesh], fromRhythm: false }])
  expect(r2.lastWeekHasPlan).toBe(false)
  expect((await buildPlanner(ORG, '2026-10-22', NOW)).lastWeekHasPlan).toBe(true)   // the 15th–16th are "last week" from the 22nd
})

test('now just after IST midnight is the IST date', async () => {
  await connectDB()
  expect((await plannerToday(ORG, new Date('2026-10-15T18:45:00Z'))).today).toBe('2026-10-16')
})

test('day sheet: everyone on the roster, tasks with co-workers; onlyUid narrows', async () => {
  const { ramesh, sunita } = await seed()
  await buildPlanner(ORG, undefined, NOW)   // creates the PlannerProduct (display name)
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-15', plannedUnits: 40, assignees: [ramesh, sunita], updatedBy: 'mgr' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 60, assignees: [ramesh], updatedBy: 'mgr' })
  const sheet = await buildDaySheet(ORG, '2026-10-15')
  expect(sheet.people.map(p => [p.name, p.tasks.map(t => `${t.plannedUnits} ${t.step} ${t.displayName} [${t.with.join(',')}]`)])).toEqual([
    ['Ramesh', ['60 filling_casing Sharbati Atta 1kg []', '40 dispatch Sharbati Atta 1kg [Sunita]']],
    ['Sunita', ['40 dispatch Sharbati Atta 1kg [Ramesh]']],
  ])
  const mine = await buildDaySheet(ORG, '2026-10-15', sunita)
  expect(mine.people).toHaveLength(1)
  expect(mine.people[0].tasks).toHaveLength(1)
})

test('people not in MFlow get their own day-sheet card and come back in the picker list', async () => {
  const { ramesh } = await seed()
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-15', plannedUnits: 40, assignees: [ramesh, 'name:Ravi K'], updatedBy: 'mgr' })
  const sheet = await buildDaySheet(ORG, '2026-10-15')
  const ravi = sheet.people.find(p => p.userId === 'name:Ravi K')!
  expect(ravi).toMatchObject({ name: 'Ravi K', guest: true })
  expect(ravi.tasks[0].with).toEqual(['Ramesh'])
  expect(sheet.people.find(p => p.name === 'Ramesh')!.tasks[0].with).toEqual(['Ravi K'])
  expect((await buildPlanner(ORG, undefined, NOW)).guests).toEqual(['name:Ravi K'])
})

test('an order past its date stays on its day as a closed flag, not planned', async () => {
  await seed()
  await PoDraft.create({ orgId: ORG, clientName: 'Zepto', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-OLD',
    dispatchTargetDate: new Date('2026-10-13T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 30, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const week = await buildPlanner(ORG, '2026-10-12', NOW)
  const p = week.products.find(r => r.ourSku === 'MS-A')!
  expect(p.requiredUnits).toBe(100)   // the late order is not demand
  expect(p.sos.map(s => s.target)).toEqual(['2026-10-16'])
  expect(p.closedSos).toMatchObject([{ target: '2026-10-13', units: 30, poNumbers: ['PO-OLD'] }])
  // Viewed from today, nothing before today is shown (and nothing due today is closed), so no closed flags.
  expect((await buildPlanner(ORG, undefined, NOW)).products[0].closedSos).toEqual([])
})

test('a product whose only order this week is past its date keeps its row', async () => {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'S2', ourSku: 'MS-B', productLabel: 'Ragi 500g', packSizeGrams: 500, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G1', status: 'completed', createdBy: 'seed', poNumber: 'PO-B',
    dispatchTargetDate: new Date('2026-10-14T07:30:00Z'), lines: [{ clientSku: 'S2', qty: 40, productLabel: 'Ragi 500g', packSizeGrams: 500 }] })
  const p = (await buildPlanner(ORG, '2026-10-12', NOW)).products.find(r => r.ourSku === 'MS-B')!
  expect(p).toMatchObject({ requiredUnits: 0, sos: [], shortSteps: [], closedSos: [{ target: '2026-10-14', units: 40 }] })
})

test('closed flags stay inside the window, however far back it starts', async () => {
  await seed()
  await PoDraft.create({ orgId: ORG, clientName: 'Zepto', clientGstin: 'G1', status: 'completed', createdBy: 'seed', poNumber: 'PO-AUG',
    dispatchTargetDate: new Date('2026-08-20T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 30, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  await PoDraft.create({ orgId: ORG, clientName: 'Zepto', clientGstin: 'G1', status: 'completed', createdBy: 'seed', poNumber: 'PO-OCT',
    dispatchTargetDate: new Date('2026-10-13T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 30, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const aug = await buildPlanner(ORG, '2026-08-17', NOW)
  expect(aug.products.find(r => r.ourSku === 'MS-A')!.closedSos.map(s => s.poNumbers[0])).toEqual(['PO-AUG'])
})

test('an order due today that is already completed shows as a closed flag on today; an open one stays red', async () => {
  await seed()
  await PoDraft.create({ orgId: ORG, clientName: 'Moksh', clientGstin: 'G1', status: 'completed', createdBy: 'seed', poNumber: 'PO-DONE',
    dispatchTargetDate: new Date('2026-10-15T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 25, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  await PoDraft.create({ orgId: ORG, clientName: 'Moksh', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-OPEN',
    dispatchTargetDate: new Date('2026-10-15T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 10, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const p = (await buildPlanner(ORG, undefined, NOW)).products.find(r => r.ourSku === 'MS-A')!
  expect(p.closedSos).toMatchObject([{ target: '2026-10-15', units: 25, poNumbers: ['PO-DONE'] }])
  expect(p.sos.map(s => s.poNumbers[0]).sort()).toEqual(['PO-1', 'PO-OPEN'])
})

test('a catalog product with no order is offered, and gets a row once it has work (Thekua before its PO)', async () => {
  const { ramesh } = await seed()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G2', clientSku: 'T1', ourSku: 'MS-THEKUA', productLabel: 'Thekua 200g', packSizeGrams: 200, status: 'confirmed' })
  const before = await buildPlanner(ORG, undefined, NOW)
  expect(before.products.map(r => r.ourSku)).toEqual(['MS-A'])
  expect(before.others.map(r => r.ourSku)).toEqual(['MS-THEKUA'])
  expect(before.others[0]).toMatchObject({ displayName: 'Thekua 200g', requiredUnits: 0, sos: [] })
  const saved = await applyPatches(ORG, 'seed', [{ ourSku: 'MS-THEKUA', step: 'filling_casing', date: '2026-10-15', plannedUnits: 50, assignees: [ramesh] }], NOW)
  expect(saved.skipped).toEqual([])
  const after = await buildPlanner(ORG, undefined, NOW)
  expect(after.products.map(r => r.ourSku).sort()).toEqual(['MS-A', 'MS-THEKUA'])
  expect(after.others).toEqual([])
})

test('an expired order past its date shows as a closed flag marked expired', async () => {
  await seed()
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G1', status: 'expired', createdBy: 'seed', poNumber: 'PO-EXP',
    dispatchTargetDate: new Date('2026-10-13T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 40, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const p = (await buildPlanner(ORG, '2026-10-12', NOW)).products.find(r => r.ourSku === 'MS-A')!
  expect(p.closedSos).toMatchObject([{ poNumbers: ['PO-EXP'], expired: true }])
})
