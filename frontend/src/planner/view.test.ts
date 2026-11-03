import { expect, test } from 'vitest'
import { cellKey, channelsOf, dispatchToday, poTarget, visibleProducts, dispatchTotals, narrowToStep, parseCellKey, stepTotals, withPatches } from './view'
import type { PlannerResponse, PlannerRow } from './types'
import { addDays, fmtDay } from './dates'
import { cellTone } from './cellTone'

test('cell keys round-trip, including unmapped keys with colons', () => {
  expect(parseCellKey(cellKey('unmapped:29AB:SKU 1', 'dispatch', '2026-10-15'))).toEqual({ ourSku: 'unmapped:29AB:SKU 1', step: 'dispatch', date: '2026-10-15' })
})
test('dates are timezone-proof', () => {
  expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
  expect(fmtDay('2026-10-15')).toBe('Thu 15')
})
test('cell tones', () => {
  const c = (date: string, plannedUnits: number, doneUnits: number | null) => ({ date, plannedUnits, doneUnits, assignees: [] })
  expect(cellTone(c('2026-10-14', 10, null), '2026-10-15')).toBe('nodone')
  expect(cellTone(c('2026-10-14', 10, 10), '2026-10-15')).toBe('met')
  expect(cellTone(c('2026-10-15', 10, 4), '2026-10-15')).toBe('under')
  expect(cellTone(c('2026-10-15', 10, 0), '2026-10-15')).toBe('zero')
  expect(cellTone(c('2026-10-16', 10, null), '2026-10-15')).toBe('planned')
  expect(cellTone(undefined, '2026-10-15')).toBe('empty')
})

test('withPatches: shows an edit at once and leaves other products untouched', () => {
  const cell = (date: string, plannedUnits: number, assignees: string[] = []) => ({ date, plannedUnits, doneUnits: null, assignees })
  const row = (ourSku: string, cells = [cell('2026-10-15', 10, ['u1'])]) => ({
    ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, sos: [], shortSteps: [],
    firstTarget: null, lastTarget: null, behind: false, familyId: null, onRolls: false,
    steps: [{ step: 'dispatch' as const, on: true, short: false, behindUnits: 0, missingActuals: 0, cells }],
  })
  const data: PlannerResponse = { today: '2026-10-15', start: '2026-10-15', dates: [], people: [], guests: [], lastWeekHasPlan: false, products: [row('A'), row('B')],
    families: [], teams: [], buffers: [], hasRhythm: false,
    hours: { people: [], ffs: { hours: [], runs: [], changeovers: [] }, small: { hours: [], units: [], dailyMax: 0 } }, tasks: [], short: [], prepShort: [] }
  const next = withPatches(data, [
    { ourSku: 'A', step: 'dispatch', date: '2026-10-15', assignees: ['u2', 'u1'], addAssignees: true },
    { ourSku: 'A', step: 'dispatch', date: '2026-10-16', plannedUnits: 5 },
  ])
  expect(next.products[1]).toBe(data.products[1])
  // A person's edit: the tile shows the person icon at once. The app's own (auto) keeps the system icon.
  expect(next.products[0].steps[0].cells).toEqual([{ ...cell('2026-10-15', 10, ['u1', 'u2']), bySystem: false }, { ...cell('2026-10-16', 5), bySystem: false }])
  const auto = withPatches(data, [{ ourSku: 'B', step: 'dispatch', date: '2026-10-17', plannedUnits: 7, auto: true }])
  expect(auto.products[1].steps[0].cells[1]).toMatchObject({ plannedUnits: 7, bySystem: true })
  const sys = { ...data, products: [row('A', [{ ...cell('2026-10-15', 10), bySystem: true } as any])] }
  expect(withPatches(sys, [{ ourSku: 'A', step: 'dispatch', date: '2026-10-15', doneUnits: 9 }]).products[0].steps[0].cells[0].bySystem).toBe(true)   // a count keeps it
  expect(data.products[0].steps[0].cells).toHaveLength(1)   // the old plan is not mutated (undo diffs it)
})

test('dispatch today filter + dispatch totals across products', () => {
  const row = (ourSku: string, dispatch: { date: string; plannedUnits: number; doneUnits: number | null }[], due: string | null = null): PlannerRow => ({
    ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, shortSteps: [],
    sos: due ? [{ key: 'k', brand: 'B', soCode: 'S', poNumbers: [], units: 5, target: due, missed: false }] : [],
    firstTarget: due, lastTarget: due, behind: false, familyId: null, onRolls: false,
    steps: [{ step: 'dispatch', on: true, short: false, behindUnits: 0, missingActuals: 0, cells: dispatch.map(c => ({ ...c, assignees: [] })) }],
  })
  const T = '2026-10-17'
  const a = row('A', [{ date: T, plannedUnits: 100, doneUnits: 80 }, { date: '2026-10-18', plannedUnits: 50, doneUnits: null }])
  const b = row('B', [{ date: T, plannedUnits: 20, doneUnits: null }])
  const c = row('C', [], T), d = row('D', [{ date: '2026-10-18', plannedUnits: 9, doneUnits: null }])
  expect([a, b, c, d].filter(r => dispatchToday(r, T)).map(r => r.ourSku)).toEqual(['A', 'B', 'C'])
  const t = dispatchTotals([a, b, c, d], [T, '2026-10-18', '2026-10-19'])
  expect(t.get(T)).toMatchObject({ planned: 120, done: 80, notEntered: 20 })
  expect(t.get('2026-10-18')).toMatchObject({ planned: 59, done: null, notEntered: 59 })
  expect(t.get('2026-10-19')).toMatchObject({ planned: 0, done: null, notEntered: 0 })
  // Each product's part, so the day's total can be checked on hover.
  expect(t.get(T)!.lines.map(l => [l.ourSku, l.planned, l.done])).toEqual([['A', 100, 80], ['B', 20, null]])
  expect(t.get('2026-10-19')!.lines).toEqual([])
})

test('step filter: only products that do the step, each with just that row; totals follow the step', () => {
  const c = (date: string, plannedUnits: number, doneUnits: number | null) => ({ date, plannedUnits, doneUnits, assignees: [] })
  const mk = (ourSku: string, stickering: boolean): PlannerRow => ({
    ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, sos: [], shortSteps: [],
    firstTarget: null, lastTarget: null, behind: false, familyId: null, onRolls: !stickering,
    steps: [
      { step: 'stickering', on: stickering, short: false, behindUnits: 0, missingActuals: 0, cells: stickering ? [c('2026-10-15', 300, 250), c('2026-10-16', 200, null)] : [] },
      { step: 'filling_casing', on: true, short: false, behindUnits: 0, missingActuals: 0, cells: [c('2026-10-15', 500, 500)] },
    ],
  })
  const rows = [mk('POUCH', true), mk('ROLL', false)]
  expect(narrowToStep(rows, 'all')).toBe(rows)
  const st = narrowToStep(rows, 'stickering')
  expect(st.map(r => [r.ourSku, r.steps.map(s => s.step)])).toEqual([['POUCH', ['stickering']]])   // rolls are never stickered
  const t = stepTotals(rows, ['2026-10-15', '2026-10-16'], 'stickering')
  expect(t.get('2026-10-15')).toMatchObject({ planned: 300, done: 250, notEntered: 0 })
  expect(t.get('2026-10-16')).toMatchObject({ planned: 200, done: null, notEntered: 200 })
})

test('clientCode: two letters per client', async () => {
  const { clientCode } = await import('./PlanGrid')
  expect(['Blinkit Hyderabad', 'Zomato Hyperpure', 'FirstClub', 'NOICE', 'Moksh', 'Blinkit Bangalore'].map(clientCode)).toEqual(['BH', 'ZH', 'FC', 'NO', 'MO', 'BB'])
})

test('channel filter: none ticked shows every product; ticked shows products with an order (open or closed) from them', () => {
  const so = (brand: string) => ({ key: brand, brand, soCode: 'S', poNumbers: [], units: 5, target: '2026-10-17', missed: false })
  const row = (ourSku: string, open: string[], closed: string[] = []): PlannerRow => ({
    ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, shortSteps: [],
    sos: open.map(so), closedSos: closed.map(so), firstTarget: null, lastTarget: null, behind: false, familyId: null, onRolls: false, steps: [],
  })
  const data = { today: '2026-10-17', products: [row('A', ['Blinkit']), row('B', ['FirstClub', 'Blinkit']), row('C', [], ['FirstClub']), row('D', [])] } as unknown as PlannerResponse
  const show = (channels: string[]) => visibleProducts(data, { query: '', filter: 'all', only: null, condensed: false, channels: new Set(channels) }).map(r => r.ourSku)
  expect(channelsOf(data)).toEqual(['Blinkit', 'FirstClub'])
  expect(show([])).toEqual(['A', 'B', 'C', 'D'])
  expect(show(['FirstClub'])).toEqual(['B', 'C'])
  expect(show(['Blinkit', 'FirstClub'])).toEqual(['A', 'B', 'C'])
  expect(show(['Moksh'])).toEqual([])
})

test('day target from the POs: orders due by the next due date, less this step planned on other days from today', () => {
  const so = (key: string, brand: string, target: string, units: number) => ({ key, brand, soCode: 'S', poNumbers: [], units, target, missed: false })
  const cell = (date: string, plannedUnits: number) => ({ date, plannedUnits, doneUnits: null, assignees: [] })
  const row = (cells: ReturnType<typeof cell>[] = []) => ({
    sos: [so('a', 'Blinkit', '2026-10-23', 120), so('b', 'FirstClub', '2026-10-23', 80), so('c', 'Blinkit', '2026-10-23', 30), so('d', 'Moksh', '2026-10-25', 50)],
    steps: [{ step: 'filling_casing', cells }],
  }) as unknown as PlannerRow
  const T = '2026-10-20'
  expect(poTarget(row(), 'filling_casing', '2026-10-23', T)).toMatchObject({ units: 230, due: '2026-10-23', planned: 0, parts: [{ brand: 'Blinkit', units: 150 }, { brand: 'FirstClub', units: 80 }] })
  // Split over two days: Tue already has 150, so Wed asks for the rest.
  expect(poTarget(row([cell('2026-10-21', 150)]), 'filling_casing', '2026-10-22', T)).toMatchObject({ units: 80, need: 230, planned: 150 })
  // A day past the first due date covers both dates' orders, less all planned up to the second.
  expect(poTarget(row([cell('2026-10-21', 230)]), 'filling_casing', '2026-10-24', T)).toMatchObject({ units: 50, due: '2026-10-25' })
  // Past days are not counted (shipped work is already out of what is left); other steps are not counted.
  expect(poTarget(row([cell('2026-10-19', 230)]), 'filling_casing', '2026-10-22', T)?.units).toBe(230)
  expect(poTarget(row([cell('2026-10-21', 230)]), 'mixing', '2026-10-22', T)?.units).toBe(230)   // filling's plan does not count for mixing
  // Everything covered: no suggestion.
  expect(poTarget(row([cell('2026-10-21', 230)]), 'filling_casing', '2026-10-22', T)).toBeNull()
  expect(poTarget({ sos: [], steps: [] } as unknown as PlannerRow, 'filling_casing', '2026-10-23', T)).toBeNull()
})
