import { expect, test } from 'vitest'
import { forNote, parsePaste, printDay, putAllPatches, SECTIONS, uncoveredSkus, workRow, workSections } from './workView'
import type { DispatchRow } from './dispatchView'
import type { PlannerResponse, PlannerRow } from './types'

const dates = ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10']
const cells = (m: Record<string, number>, done: Record<string, number> = {}) => Object.keys({ ...m, ...done }).map(date => ({ date, plannedUnits: m[date] ?? 0, doneUnits: done[date] ?? null, assignees: [] }))
const product = (over: Omit<Partial<PlannerRow>, 'steps'> & { steps?: unknown[] }) => ({
  ourSku: 'A', displayName: 'Ragi Flour', packSizeGrams: 500, familyId: 'f', inCatalog: true, onRolls: false, steps: [], ...over,
}) as unknown as PlannerRow
const step = (name: string, on: boolean, c = cells({})) => ({ step: name, on, cells: c })
const disp = (over: Partial<DispatchRow> = {}) => ({ ourSku: 'A', ordered: 1000, planned: 800, shipped: 0, orders: [{ channelKey: 'F' }], ...over }) as unknown as DispatchRow
const sec = (k: string) => SECTIONS.find(s => s.key === k)!

test('stickering needs the PO quantity, an edited target replaces it, and what shipped counts as done', () => {
  const r = product({ steps: [step('stickering', true, cells({ '2026-11-05': 300 }))] })
  const a = workRow(sec('stickering'), r, disp(), dates, undefined, 'plan', dates[0])
  expect([a.needed, a.left, a.canEditTarget, a.targetEdited]).toEqual([1000, 700, true, false])
  expect(workRow(sec('stickering'), r, disp(), dates, 400, 'plan', dates[0])).toMatchObject({ needed: 400, left: 100, targetEdited: true })
  expect(workRow(sec('stickering'), r, disp({ shipped: 600 }), dates, undefined, 'plan', dates[0]).left).toBe(400)
})

test('filling needs the planned dispatch, and Actual measures counts rather than plans', () => {
  const r = product({ steps: [step('filling_casing', true, cells({ '2026-11-05': 500 }, { '2026-11-05': 200 }))] })
  expect(workRow(sec('ffs'), r, disp(), dates, undefined, 'plan', dates[0])).toMatchObject({ needed: 800, left: 300, canEditTarget: false })
  expect(workRow(sec('ffs'), r, disp(), dates, undefined, 'actual', dates[0]).left).toBe(600)
})

test('filling counts only what shipped this week: the dispatch plan already leaves out earlier shipments', () => {
  // Sprouted Ragi, 2026-11-09: 100 ordered, 20 shipped last week, 80 planned to go. Nothing filled yet, so 80 left.
  const r = product({ steps: [step('filling_casing', true, cells({})), step('dispatch', true, cells({ '2026-11-10': 80 }))] })
  expect(workRow(sec('hand'), r, disp({ ordered: 100, planned: 80, shipped: 20 }), dates, undefined, 'plan', dates[0]).left).toBe(80)
  // Shipped on a day this week was filled, even with no filling count typed.
  const gone = product({ steps: [step('filling_casing', true, cells({})), step('dispatch', true, [{ date: '2026-11-05', plannedUnits: 80, doneUnits: 50, shipped: true, assignees: [] }] as never)] })
  expect(workRow(sec('hand'), gone, disp({ ordered: 100, planned: 80, shipped: 70 }), dates, undefined, 'plan', dates[0]).left).toBe(30)
})

test('too late: filling after its dispatch, or a step after its filling; same day is on time', () => {
  const late = product({ steps: [step('filling_casing', true, cells({ '2026-11-09': 800 })), step('dispatch', true, cells({ '2026-11-07': 800 }))] })
  expect(workRow(sec('ffs'), late, disp(), dates, undefined, 'plan', dates[0]).late).toBe(true)
  const same = product({ steps: [step('filling_casing', true, cells({ '2026-11-07': 800 })), step('dispatch', true, cells({ '2026-11-07': 800 }))] })
  expect(workRow(sec('ffs'), same, disp(), dates, undefined, 'plan', dates[0]).late).toBe(false)
  const prep = product({ steps: [step('mixing', true, cells({ '2026-11-08': 800 })), step('filling_casing', true, cells({ '2026-11-07': 800 }))] })
  expect(workRow(sec('mixing'), prep, disp(), dates, undefined, 'plan', dates[0]).late).toBe(true)
  expect(workRow(sec('mixing'), prep, disp(), dates, undefined, 'actual', dates[0]).late).toBe(false)
})

test('too late only looks at today and later: a day gone by is locked, so it cannot be fixed', () => {
  // The Cheeni Thekua case: behind filling on Wed and Thu, but all that is needed is placed by Fri.
  const r = product({ steps: [step('making', true, cells({ '2026-11-04': 40, '2026-11-05': 40, '2026-11-06': 20 })), step('filling_casing', true, cells({ '2026-11-04': 50, '2026-11-05': 60 }))] })
  const need = disp({ planned: 100 })
  expect(workRow(sec('making'), r, need, dates, undefined, 'plan', '2026-11-06').late).toBe(false)
  expect(workRow(sec('making'), r, need, dates, undefined, 'plan', '2026-11-04').late).toBe(true)
})

test('not enough placed is what is left, not too late', () => {
  const none = product({ steps: [step('filling_casing', true), step('dispatch', true, cells({ '2026-11-07': 800 }))] })
  expect(workRow(sec('ffs'), none, disp(), dates, undefined, 'plan', dates[0])).toMatchObject({ late: false, left: 800 })
  const part = product({ steps: [step('stickering', true, cells({ '2026-11-05': 400 })), step('filling_casing', true, cells({ '2026-11-04': 800 }))] })
  expect(workRow(sec('stickering'), part, disp(), dates, 800, 'plan', dates[0])).toMatchObject({ late: false, left: 400 })
})

test('sections hold only products that need the task, by how they are filled, in work order', () => {
  const data = { dates, families: [{ id: 'f', filling: 'ffs' }, { id: 'h', filling: 'hand' }], products: [
    product({ steps: [step('stickering', true), step('filling_casing', true)] }),
    product({ ourSku: 'B~roll', displayName: 'Roll', steps: [step('stickering', true), step('filling_casing', true)] }),      // rolls: no stickers
    product({ ourSku: 'C', displayName: 'Sharbati Atta', packSizeGrams: 5000, steps: [step('stickering', true), step('filling_casing', true)] }),  // 5 kg: no stickers
    product({ ourSku: 'D', displayName: 'Mix', familyId: 'h', steps: [step('stickering', false), step('filling_casing', true)] }),                // stickering off
    product({ ourSku: 'E', displayName: 'No demand', steps: [step('filling_casing', true)] }),
    product({ ourSku: 'U', inCatalog: false, steps: [step('filling_casing', true)] }),
  ] } as unknown as PlannerResponse
  const dispatch = ['A', 'B~roll', 'C', 'D', 'U'].map(ourSku => disp({ ourSku }))
  const out = workSections(data, dispatch, [], 'plan')
  expect(out.map(s => [s.def.key, s.rows.map(r => r.ourSku)])).toEqual([
    ['stickering', ['A']],
    ['ffs', ['A', 'C', 'B~roll'].sort((x, y) => ({ A: 'Ragi Flour', C: 'Sharbati Atta', 'B~roll': 'Roll' } as Record<string, string>)[x].localeCompare(({ A: 'Ragi Flour', C: 'Sharbati Atta', 'B~roll': 'Roll' } as Record<string, string>)[y]))],
    ['hand', ['D']],
  ])
  expect(uncoveredSkus(out).has('A')).toBe(true)
})

test('put all here adds what is left to that day, and skips rows with nothing left or split by person', () => {
  const day = (date: string, planned: number, split = false) => ({ date, planned, done: null, split })
  const row = (ourSku: string, left: number, days: ReturnType<typeof day>[]) => ({ ourSku, step: 'stickering', left, days }) as never
  expect(putAllPatches([row('A', 300, [day('d1', 100)]), row('B', 0, [day('d1', 50)]), row('C', 40, [day('d1', 10, true)])], 'd1'))
    .toEqual([{ ourSku: 'A', step: 'stickering', date: 'd1', plannedUnits: 400 }])
})

test('pasted text goes down by line and across by tab', () => {
  expect(parsePaste('1,000\n480\n')).toEqual([[1000], [480]])
  expect(parsePaste('10\t20\r\n\t5')).toEqual([[10, 20], [0, 5]])
  expect(parsePaste('24+24')).toEqual([[48]])
})

test('filling placed by the app is marked auto; the same cell edited by hand is not', () => {
  const c = (bySystem: boolean, fromRhythm = false) => [{ date: dates[1], plannedUnits: 50, doneUnits: null, assignees: [], bySystem, fromRhythm }]
  const row = (x: unknown[]) => product({ steps: [step('filling_casing', true, x as never)] })
  expect(workRow(sec('ffs'), row(c(true)), disp(), dates, undefined, 'plan', dates[0]).days[1].auto).toBe(true)
  expect(workRow(sec('ffs'), row(c(false)), disp(), dates, undefined, 'plan', dates[0]).days[1].auto).toBe(false)
  expect(workRow(sec('ffs'), row(c(true, true)), disp(), dates, undefined, 'plan', dates[0]).days[1].auto).toBe(false)   // rhythm
})

test('a printed line says when it ships and for whom', () => {
  const fmt = (d: string) => d.slice(8)
  const order = (channel: string, target: string, owed = 10) => ({ channel, target, owed })
  const d = (orders: unknown[], days: unknown[], ahead?: unknown[]) => ({ orders, days, ahead }) as unknown as DispatchRow
  // Ships on the 7th: the orders owed by then, not the later one.
  expect(forNote(d([order('Blinkit', '2026-11-06'), order('Zepto', '2026-11-07'), order('Swiggy', '2026-11-12')], [{ date: '2026-11-07', planned: 30 }]), '2026-11-05', fmt)).toBe('ships 07 · Blinkit, Zepto')
  // The server's plan ahead counts too; nothing due by then names the earliest order.
  expect(forNote(d([order('Swiggy', '2026-11-12')], [], [{ date: '2026-11-11', units: 5 }]), '2026-11-05', fmt)).toBe('ships 11 · Swiggy')
  expect(forNote(d([order('Swiggy', '2026-11-12', 0)], []), '2026-11-05', fmt)).toBe('')
  expect(forNote(undefined, '2026-11-05', fmt)).toBe('')
})

test('a day sheet lists each section with work that day, its crew, total and hours', () => {
  const r = product({ steps: [step('filling_casing', true, cells({ '2026-11-05': 40 })), step('dispatch', true, cells({ '2026-11-06': 40 }))] })
  const data = { products: [r], families: [{ id: 'f', filling: 'ffs' }], dates, today: dates[0] } as unknown as PlannerResponse
  const secs = workSections(data, [disp({ planned: 40 })], [], 'plan')
  const blocks = printDay(secs, '2026-11-05', dates, {
    crewOf: new Map([['ffs', dates.map((_, i) => (i === 1 ? ['u1'] : []))]]), hoursOf: new Map([['ffs', dates.map(() => 2)]]),
    dispatchOf: () => undefined, nameOf: id => (id === 'u1' ? 'Ramesh' : id), fmt: x => x, label: x => x.name,
  })
  expect(blocks).toEqual([{ key: 'ffs', name: 'Filling, FFS machine', date: '2026-11-05', crew: ['Ramesh'], total: 40, hours: 2,
    lines: [{ key: 'ffs|A', name: 'Ragi Flour', units: 40, note: '' }] }])
  expect(printDay(secs, '2026-11-08', dates, { crewOf: new Map(), hoursOf: new Map(), dispatchOf: () => undefined, nameOf: x => x, fmt: x => x, label: x => x.name })).toEqual([])
})

test('channel filter: Needed, Dispatched and Remaining count only the ticked clients; Completed is shared earliest-due first', async () => {
  const { scopeToChannels } = await import('./workView')
  const row = { ordered: 300, dispatched: 120, completed: 150, remaining: 150, planned: 400 } as any
  const orders = [
    { channelKey: 'Zomato — Bangalore', target: '2026-11-20', ordered: 100, shipped: 60, open: true },
    { channelKey: 'Zomato — Hyderabad', target: '2026-11-21', ordered: 120, shipped: 40, open: true },
    { channelKey: 'FirstClub — Bangalore', target: '2026-11-22', ordered: 80, shipped: 20, open: true },
    { channelKey: 'Zomato — Hyderabad', target: '2026-11-19', ordered: 999, shipped: 0, open: false },   // closed: not counted
  ]
  expect(scopeToChannels(row, orders, [])).toBe(row)
  // Completed 150: Bangalore (due 20th) takes 100, Hyderabad (21st) takes 50 → 70 left on it.
  expect(scopeToChannels(row, orders, ['Zomato — Hyderabad'])).toMatchObject({ ordered: 120, dispatched: 40, remaining: 70, completed: 150, planned: 400 })
  expect(scopeToChannels(row, orders, ['Zomato — Bangalore', 'Zomato — Hyderabad'])).toMatchObject({ ordered: 220, dispatched: 100, remaining: 70 })
})
