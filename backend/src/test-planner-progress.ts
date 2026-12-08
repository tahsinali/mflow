import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlanCell from './models/PlanCell'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { as, expectDenied } from './test/http'
import { orderProgress, buildProgress } from './services/plannerProgress'
import { buildPlanner } from './services/plannerBoard'

const TODAY = '2026-10-16'
const so = (key: string, target: string, remainingUnits: number, dispatchedUnits = 0) => ({ key, target, remainingUnits, dispatchedUnits, receivedOn: '2026-10-13' })
const c = (date: string, plannedUnits: number, doneUnits: number | null = null) => ({ date, plannedUnits, doneUnits })

test('orderProgress: packed goes to the earliest order; planned ahead covers what is left, cumulatively', () => {
  const r = orderProgress([so('late', '2026-10-20', 1500), so('early', '2026-10-17', 1000)],
    [c('2026-10-14', 1200, 1200), c('2026-10-15', 1200, 1050), c('2026-10-16', 1000), c('2026-10-19', 300)], TODAY)
  expect(r.map(x => [x.key, x.packed, x.toPack, x.status, x.short])).toEqual([
    ['early', 1000, 0, 'ready', 0],
    ['late', 1250, 250, 'on_track', 0],                     // 2,250 counted − 1,000 → 1,250 here; 1,300 planned by Tue
  ])
  const short = orderProgress([so('a', '2026-10-17', 2600, 1000)],   // 3,600 ordered, 1,000 shipped
    [c('2026-10-14', 1200, 1200), c('2026-10-15', 1200, 1050), c('2026-10-16', 1200)], TODAY)
  expect(short[0]).toMatchObject({ packed: 1250, toPack: 1350, plannedAhead: 1200, status: 'short', short: 150 })
})

test('orderProgress: a past day without a count makes it unknown, never guessed', () => {
  const r = orderProgress([so('a', '2026-10-19', 4500)], [c('2026-10-14', 1500, 1500), c('2026-10-15', 1500), c('2026-10-17', 2100)], TODAY)
  expect(r[0]).toMatchObject({ status: 'unknown', missing: ['2026-10-15'], packed: 1500 })
})

test('progress: packed vs planned, dispatched by client from challans (rolls on their own row), role gate', async () => {
  await connectDB()
  const ORG = 'planner-progress', NOW = new Date('2026-10-16T06:00:00Z')
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'NOICE', clientSku: 'N1', ourSku: 'MS-A', productLabel: 'Sharbati 5kg', packSizeGrams: 5000, status: 'confirmed', onRolls: true })
  await PoDraft.create({ orgId: ORG, clientName: 'NOICE', clientGstin: 'NOICE', status: 'review', createdBy: 'seed', poNumber: 'NOI-1',
    dispatchTargetDate: new Date('2026-10-17T07:30:00Z'), lines: [{ clientSku: 'N1', qty: 3600, productLabel: 'Sharbati 5kg', packSizeGrams: 5000 }] })
  await PoDraft.collection.updateOne({ orgId: ORG, poNumber: 'NOI-1' }, { $set: { createdAt: new Date('2026-10-13T06:00:00Z') } })   // arrived Tue
  await buildPlanner(ORG, undefined, NOW)
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A~roll', step: 'filling_casing', date: '2026-10-15', plannedUnits: 1200, doneUnits: 1050, updatedBy: 's' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A~roll', step: 'filling_casing', date: '2026-10-16', plannedUnits: 1200, updatedBy: 's' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A~roll', step: 'filling_casing', date: '2026-10-17', plannedUnits: 1000, updatedBy: 's' })   // due day, ahead of today
  await Challan.create({ orgId: ORG, clientGstin: 'NOICE', poNumbers: ['NOI-1'], status: 'dispatched', createdBy: 'seed', dispatchedAt: new Date('2026-10-15T09:00:00Z'), lines: [{ clientSku: 'N1', dispatchedUnits: 1000 }] } as any)
  const r = await buildProgress(ORG, '2026-10-15', '2026-10-15', NOW)
  expect(r.products).toEqual([expect.objectContaining({ ourSku: 'MS-A~roll', planned: 1200, packed: 1050, notCounted: 0, dispatched: [{ brand: 'Noice', units: 1000 }] })])
  expect(r.lines).toEqual({ total: 1, counted: 1 })
  // 3,600 ordered, 1,000 shipped → 2,600 open; 1,050 packed − 1,000 shipped = 50 on hand; 1,200 today + 1,000 Sat planned → short 350.
  expect(r.orders[0]).toMatchObject({ ourSku: 'MS-A~roll', remaining: 2600, packed: 50, toPack: 2550, plannedAhead: 2200, status: 'short', short: 350, poNumbers: ['NOI-1'] })
  // Order runs due in the window, with fill and state; a completed run due in the window is still listed.
  await PoDraft.create({ orgId: ORG, clientName: 'NOICE', clientGstin: 'NOICE', status: 'completed', createdBy: 'seed', poNumber: 'NOI-0',
    dispatchTargetDate: new Date('2026-10-16T07:30:00Z'), lines: [{ clientSku: 'N1', qty: 500, productLabel: 'Sharbati 5kg', packSizeGrams: 5000 }] })
  const w = await buildProgress(ORG, '2026-10-16', '2026-10-22', NOW)
  expect(w.runs.map(x => [x.poNumbers.join(','), x.due, x.state, x.ordered, x.dispatched])).toEqual([
    ['NOI-0', '2026-10-16', 'closed_short', 500, 0],
    ['NOI-1', '2026-10-17', 'short', 3600, 1000],
  ])
  expect(w.runs[1].items[0]).toMatchObject({ ourSku: 'MS-A~roll', ordered: 3600, dispatched: 1000, short: 350, status: 'short' })
  expect(w.products[0]).toMatchObject({ plannedLater: 1000 })   // Sat's filling, after today
  // GRNed: "—" (null) until a GRN is filed; then Σ receivedQty across the PO's GRNs, per run and per item. Another
  // client's GRN on the same PO number and an unmapped client SKU stay out of the item; the unmapped one counts in the run.
  expect(w.runs.map(x => x.grned)).toEqual([null, null])
  const g = (qty: number, sku = 'N1', hash = `h${qty}${sku}`) => ({ uploadedAt: NOW, uploadedBy: 'seed', fileHash: hash, parsedLines: [{ clientSku: sku, receivedQty: qty }] })
  await GrnReceipt.create({ orgId: ORG, poNumber: 'NOI-1', clientGstin: 'NOICE', grns: [g(600), g(300), g(5, 'ZZ')] } as any)
  await GrnReceipt.create({ orgId: ORG, poNumber: 'NOI-1', clientGstin: 'OTHER', grns: [g(999, 'N1', 'other')] } as any)
  const wg = await buildProgress(ORG, '2026-10-16', '2026-10-22', NOW)
  expect(wg.runs.map(x => x.grned)).toEqual([null, 905])
  expect(wg.runs[1].items[0]).toMatchObject({ ourSku: 'MS-A~roll', grned: 900 })
  expectDenied(await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).get('/api/planner/progress'))
  expect((await as({ roles: ['supervisor'], orgId: ORG, uid: 's' }).get('/api/planner/progress?from=2026-10-15&to=2026-12-31')).status).toBe(400)
})
