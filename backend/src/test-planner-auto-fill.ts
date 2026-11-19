import { test, expect } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'
import PlanCell from './models/PlanCell'
import PlannerProduct from './models/PlannerProduct'
import { applyPatches } from './services/plannerCells'
import { autoFilling, fillDayFor, syncAutoFilling } from './services/plannerAutoFill'

const TODAY = '2026-11-19'                      // a Thursday
const notSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 0
const D = (date: string, planned: number, done: number | null = null, shipped = false) => ({ date, planned, done, shipped })
const F = (date: string, planned: number, managed = false, done: number | null = null) => ({ date, planned, done, managed })

test('fill day is the last working day before dispatch', () => {
  expect(fillDayFor('2026-11-21', notSunday)).toBe('2026-11-20')
  expect(fillDayFor('2026-11-23', notSunday)).toBe('2026-11-21')     // Monday → Saturday, Sunday off
  expect(fillDayFor('2026-11-23', d => notSunday(d) && d !== '2026-11-21')).toBe('2026-11-20')   // and a holiday Saturday
})

test('what a dispatch lacks goes on its fill day; gone days and today are not placed', () => {
  const out = autoFilling(TODAY, notSunday, [D('2026-11-19', 50), D('2026-11-20', 100), D('2026-11-23', 30), D('2026-11-24', 20)], [])
  expect(Object.fromEntries(out)).toEqual({ '2026-11-19': 100, '2026-11-21': 30, '2026-11-23': 20 })
})

test("the planner's own filling covers first, earliest dispatch first; its day is left to them", () => {
  // 40 filled by hand yesterday and 30 put on Fri by hand: Fri's 100 takes the 40 then 30, so 30 is still short —
  // but Thu is the fill day and is free, so it goes there. Sat's dispatch fills on Fri, which is the planner's: skipped.
  const out = autoFilling(TODAY, notSunday, [D('2026-11-20', 100), D('2026-11-21', 60)], [F('2026-11-18', 40, false, 40), F('2026-11-20', 30)])
  expect(Object.fromEntries(out)).toEqual({ '2026-11-19': 30 })
})

test("shipments already gone used up the filling before them; the app's own cells are recomputed, not counted", () => {
  const out = autoFilling(TODAY, notSunday,
    [D('2026-11-17', 0, 80, true), D('2026-11-21', 50)],
    [F('2026-11-16', 100, false, 100), F('2026-11-20', 999, true)])
  // 100 filled, 80 shipped Tue: 20 on the shelf for Sat's 50, so 30 on Fri.
  expect(Object.fromEntries(out)).toEqual({ '2026-11-20': 30 })
})

const ORG = 'planner-auto-fill'
const NOW = new Date('2026-11-19T06:00:00Z')   // 11:30 IST Thu 19 Nov
const cell = (date: string) => PlanCell.findOne({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date }).lean() as Promise<any>

test('sync places, follows the dispatch, and leaves a hand-moved filling alone', async () => {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-1',
    dispatchTargetDate: new Date('2026-11-23T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 100, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-A', displayName: 'Sharbati Atta 1kg', packSizeGrams: 1000 })
  const dispatch = async (date: string, plannedUnits: number) =>
    expect((await applyPatches(ORG, 'mgr', [{ ourSku: 'MS-A', step: 'dispatch', date, plannedUnits, assignees: [] }], NOW)).skipped).toEqual([])

  await dispatch('2026-11-23', 100)                          // Monday; Sunday is the org's default weekly off
  let r = await syncAutoFilling(ORG, 'mgr', undefined, { now: NOW })
  expect(r.changes).toMatchObject([{ ourSku: 'MS-A', date: '2026-11-21', from: 0, to: 100 }])
  expect(await cell('2026-11-21')).toMatchObject({ plannedUnits: 100, source: 'auto' })

  await dispatch('2026-11-23', 120)                          // more to ship: the filling grows
  await syncAutoFilling(ORG, 'mgr', ['MS-A'], { now: NOW })
  expect((await cell('2026-11-21')).plannedUnits).toBe(120)

  await dispatch('2026-11-23', 0); await dispatch('2026-11-25', 120)   // dispatch moved to Wed: the filling follows to Tue
  await syncAutoFilling(ORG, 'mgr', ['MS-A'], { now: NOW })
  expect(await cell('2026-11-21')).toBeNull()
  expect((await cell('2026-11-24')).plannedUnits).toBe(120)

  // The planner moves it to Mon by hand: it is theirs now, and the app adds nothing.
  await applyPatches(ORG, 'mgr', [{ ourSku: 'MS-A', step: 'filling_casing', date: '2026-11-24', plannedUnits: 0, assignees: [] },
    { ourSku: 'MS-A', step: 'filling_casing', date: '2026-11-23', plannedUnits: 120 }], NOW)
  r = await syncAutoFilling(ORG, 'mgr', ['MS-A'], { now: NOW })
  expect(r.changes).toEqual([])
  expect(await cell('2026-11-23')).toMatchObject({ plannedUnits: 120 })
  expect((await cell('2026-11-23')).source).toBeUndefined()
  expect(await cell('2026-11-24')).toBeNull()

  // The dispatch moves again: the planner's filling stays where they put it.
  await dispatch('2026-11-25', 0); await dispatch('2026-11-27', 120)
  await syncAutoFilling(ORG, 'mgr', ['MS-A'], { now: NOW })
  expect((await cell('2026-11-23')).plannedUnits).toBe(120)
  expect(await cell('2026-11-26')).toBeNull()
})
