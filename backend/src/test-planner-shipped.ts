import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlanCell from './models/PlanCell'
import Challan from './models/Challan'
import { allocateShipped } from './services/plannerShipped'
import { buildPlanner } from './services/plannerBoard'
import { weekStartFor } from './services/plannerMath'
import { as } from './test/http'

const p = (date: string, plannedUnits: number) => ({ date, plannedUnits })
const s = (date: string, units: number) => ({ date, units })

test('allocateShipped: same-day plan first, then the earliest plan with room; extra has no plan', () => {
  // Planned Thu, went Fri → Thu's plan moves to Fri.
  expect(allocateShipped([p('2026-10-15', 300)], [s('2026-10-16', 300)])).toEqual([{ from: '2026-10-15', to: '2026-10-16', units: 300 }])
  // A shipment meets its own day's plan before an earlier one.
  expect(allocateShipped([p('2026-10-15', 300), p('2026-10-16', 300)], [s('2026-10-16', 300)])).toEqual([{ from: '2026-10-16', to: '2026-10-16', units: 300 }])
  // Shipped early in one go → both plans move to that day (the 15th's plan was made before the 14th, on the 13th).
  expect(allocateShipped([p('2026-10-14', 300), { ...p('2026-10-15', 300), madeOn: '2026-10-13' }], [s('2026-10-14', 600)])).toEqual([
    { from: '2026-10-14', to: '2026-10-14', units: 300 }, { from: '2026-10-15', to: '2026-10-14', units: 300 }])
  // More than planned → the extra has no plan. Nothing shipped → no moves (never a 0).
  expect(allocateShipped([p('2026-10-14', 300)], [s('2026-10-16', 450)])).toEqual([{ from: '2026-10-14', to: '2026-10-16', units: 300 }, { from: null, to: '2026-10-16', units: 150 }])
  expect(allocateShipped([p('2026-10-14', 300)], [])).toEqual([])
})

test('plan grid: Dispatch follows the shipments — a late one carries its plan to the day it went', async () => {
  await connectDB()
  const ORG = 'planner-shipped', NOW = new Date('2026-10-17T10:00:00Z')
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'NOICE', clientSku: 'N1', ourSku: 'MS-A', productLabel: 'Sharbati 5kg', packSizeGrams: 5000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'NOICE', clientGstin: 'NOICE', status: 'review', createdBy: 'seed', poNumber: 'NOI-1',
    dispatchTargetDate: new Date('2026-10-19T07:30:00Z'), lines: [{ clientSku: 'N1', qty: 900, productLabel: 'Sharbati 5kg', packSizeGrams: 5000 }] })
  await buildPlanner(ORG, '2026-10-14', NOW)
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-15', plannedUnits: 300, updatedBy: 's' })            // Thu, went Fri
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-16', plannedUnits: 300, doneUnits: 280, updatedBy: 's' })   // typed
  await Challan.create({ orgId: ORG, clientGstin: 'NOICE', poNumbers: ['NOI-1'], status: 'dispatched', createdBy: 'seed', dispatchedAt: new Date('2026-10-16T09:00:00Z'), lines: [{ clientSku: 'N1', dispatchedUnits: 300 }] } as any)
  const row = (await buildPlanner(ORG, '2026-10-14', NOW)).products.find(r => r.ourSku === 'MS-A')!
  const cells = row.steps.find(x => x.step === 'dispatch')!.cells
  // Friday's shipment meets Friday's plan first (so Friday's typed 280 gives way to the 300 shipped); Thursday's
  // plan is still to go and keeps its day.
  expect(cells.map(c => [c.date, c.plannedUnits, c.doneUnits, !!c.shipped, c.movedFrom ?? null])).toEqual([
    ['2026-10-15', 300, null, false, null],
    ['2026-10-16', 300, 300, true, null],
  ])
  // A second shipment on Saturday takes Thursday's plan with it: Thursday empties, Saturday shows it, "planned Thu".
  await Challan.create({ orgId: ORG, clientGstin: 'NOICE', poNumbers: ['NOI-1'], status: 'dispatched', createdBy: 'seed', dispatchedAt: new Date('2026-10-17T05:00:00Z'), lines: [{ clientSku: 'N1', dispatchedUnits: 350 }] } as any)
  const after = (await buildPlanner(ORG, '2026-10-14', NOW)).products.find(r => r.ourSku === 'MS-A')!.steps.find(x => x.step === 'dispatch')!.cells
  expect(after.map(c => [c.date, c.plannedUnits, c.doneUnits, !!c.shipped, c.movedFrom ?? null])).toEqual([
    ['2026-10-16', 300, 300, true, null],
    ['2026-10-17', 300, 350, true, [{ date: '2026-10-15', units: 300 }]],
  ])
  expect(await PlanCell.countDocuments({ orgId: ORG, step: 'dispatch', date: '2026-10-15', plannedUnits: 300 })).toBe(1)   // the saved plan is untouched
})

test('the window opens on the most recent Wednesday (today if it is one)', async () => {
  expect(['2026-10-14', '2026-10-17', '2026-10-20', '2026-10-21'].map(weekStartFor)).toEqual(['2026-10-14', '2026-10-14', '2026-10-14', '2026-10-21'])
  await connectDB()
  const r = await as({ roles: ['supervisor'], orgId: 'planner-shipped-start', uid: 's' }).get('/api/planner')
  expect(r.status).toBe(200)
  expect(new Date(`${r.body.start}T00:00:00Z`).getUTCDay()).toBe(3)
})

test('allocateShipped: a shipment never takes a later plan made on or after its own day; an earlier-made one it may', () => {
  // NOICE, 2026-11-18: unplanned daily shipments on the 16th-18th, Thursday's plan typed on the 18th.
  const ships = [{ date: '2026-11-16', units: 751 }, { date: '2026-11-17', units: 530 }, { date: '2026-11-18', units: 256 }]
  expect(allocateShipped([{ date: '2026-11-19', plannedUnits: 484, madeOn: '2026-11-18' }], ships).filter(m => m.from)).toEqual([])
  // Made on the 17th for the 19th, shipped early on the 18th: that is the plan, gone early.
  expect(allocateShipped([{ date: '2026-11-19', plannedUnits: 300, madeOn: '2026-11-17' }], [{ date: '2026-11-18', units: 300 }])).toEqual([{ from: '2026-11-19', to: '2026-11-18', units: 300 }])
  // Planned Thu, shipped Fri (late) still moves, whenever the plan was made.
  expect(allocateShipped([{ date: '2026-11-19', plannedUnits: 100, madeOn: '2026-11-19' }], [{ date: '2026-11-20', units: 100 }])).toEqual([{ from: '2026-11-19', to: '2026-11-20', units: 100 }])
})
