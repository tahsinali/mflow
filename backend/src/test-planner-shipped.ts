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

test('allocateShipped: credited to the plan whatever day it went; earliest plan first; extra on its own day', () => {
  // Planned Wed, went Thu → counts on Wed.
  expect([...allocateShipped([p('2026-10-14', 300)], [s('2026-10-15', 300)])]).toEqual([['2026-10-14', 300]])
  // Shipped early in one go → fills Wed then Thu.
  expect([...allocateShipped([p('2026-10-14', 300), p('2026-10-15', 300)], [s('2026-10-14', 600)])]).toEqual([['2026-10-14', 300], ['2026-10-15', 300]])
  // More than planned → the extra counts on the day it shipped.
  expect([...allocateShipped([p('2026-10-14', 300)], [s('2026-10-16', 450)])]).toEqual([['2026-10-14', 300], ['2026-10-16', 150]])
  // Nothing planned → on the day it shipped. Nothing shipped → nothing (never a 0).
  expect([...allocateShipped([], [s('2026-10-16', 80)])]).toEqual([['2026-10-16', 80]])
  expect(allocateShipped([p('2026-10-14', 300)], []).size).toBe(0)
})

test('plan grid: a Dispatch actual comes from challans, credited to the planned day; typed counts stand elsewhere', async () => {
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
  expect(cells.map(c => [c.date, c.plannedUnits, c.doneUnits, !!c.shipped])).toEqual([
    ['2026-10-15', 300, 300, true],     // Friday's shipment counts on Thursday's plan
    ['2026-10-16', 300, 280, false],    // no shipment left for it: the typed count stands
  ])
})

test('the window opens on the most recent Wednesday (today if it is one)', async () => {
  expect(['2026-10-14', '2026-10-17', '2026-10-20', '2026-10-21'].map(weekStartFor)).toEqual(['2026-10-14', '2026-10-14', '2026-10-14', '2026-10-21'])
  await connectDB()
  const r = await as({ roles: ['supervisor'], orgId: 'planner-shipped-start', uid: 's' }).get('/api/planner')
  expect(r.status).toBe(200)
  expect(new Date(`${r.body.start}T00:00:00Z`).getUTCDay()).toBe(3)
})
