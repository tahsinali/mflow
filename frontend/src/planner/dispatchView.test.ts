import { expect, test } from 'vitest'
import { dispatchRow, dispatchSummary, tagTone, nextSort, scopedTotals, type DispatchOrder, type DispatchOrderRow } from './dispatchView'
import type { PlannerRow } from './types'

const dates = ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10']
const today = '2026-11-06'
const order = (target: string, ordered: number, shipped = 0, extra: Partial<DispatchOrder> = {}): DispatchOrder => ({
  key: `${target}-${ordered}`, soCode: 'S', poNumbers: ['PO1'], target, channelKey: 'F', channel: 'FirstClub', brand: 'FirstClub', ordered, shipped, owed: Math.max(0, ordered - shipped), ...extra,
})
const orderRow = (orders: DispatchOrder[]): DispatchOrderRow => ({ ourSku: 'A', label: 'A', packSizeGrams: 500, inCatalog: true, orders })
const row = (cells: { date: string; plannedUnits: number; doneUnits?: number | null; shipped?: boolean }[]) => ({
  ourSku: 'A', displayName: 'A', packSizeGrams: 500, familyId: null, inCatalog: true,
  steps: [{ step: 'dispatch', cells: cells.map(c => ({ assignees: [], doneUnits: null, ...c })) }],
}) as unknown as PlannerRow

test('nothing planned: still to plan and still to deliver both equal the order', () => {
  const r = dispatchRow(row([]), orderRow([order('2026-11-09', 300)]), dates, today)
  expect([r.ordered, r.planned, r.shipped, r.stillToPlan, r.stillToDeliver]).toEqual([300, 0, 0, 300, 300])
  expect([r.plan, r.ship, r.missed]).toEqual(['none', 'noship', false])
  expect(r.days[5].dues[0].short).toBe(300)
})

test('an order split over two days is fully planned', () => {
  const r = dispatchRow(row([{ date: '2026-11-07', plannedUnits: 120 }, { date: '2026-11-09', plannedUnits: 180 }]), orderRow([order('2026-11-09', 300)]), dates, today)
  expect([r.planned, r.stillToPlan, r.plan]).toEqual([300, 0, 'full'])
  expect(r.days[5].dues[0].short).toBe(0)
})

test('planned after the due date is still short on the date, even though the total covers it', () => {
  const r = dispatchRow(row([{ date: '2026-11-10', plannedUnits: 300 }]), orderRow([order('2026-11-09', 300)]), dates, today)
  expect(r.stillToPlan).toBe(300)
  expect(r.plan).toBe('part')
  expect(r.days[5].dues[0].short).toBe(300)
})

test('a past short shipment comes back as still to plan and shows as missed', () => {
  const r = dispatchRow(row([{ date: '2026-11-05', plannedUnits: 400, doneUnits: 380, shipped: true }]), orderRow([order('2026-11-05', 400, 380)]), dates, today)
  expect([r.shipped, r.stillToPlan, r.stillToDeliver, r.ship, r.missed]).toEqual([380, 20, 20, 'partship', true])
  expect(r.days[1].dues[0].short).toBe(20)
  expect(r.days[1].locked).toBe(true)
  expect(r.days[2].locked).toBe(false)
})

test("today's plan only covers what has not already left today", () => {
  const r = dispatchRow(row([{ date: today, plannedUnits: 100, doneUnits: 60, shipped: true }]), orderRow([order(today, 100, 60)]), dates, today)
  expect([r.stillToPlan, r.stillToDeliver, r.plan]).toEqual([0, 40, 'full'])
})

test('a closed or expired PO needs no more plan but still counts as ordered', () => {
  const r = dispatchRow(row([]), orderRow([order('2026-11-09', 300, 100, { owed: 0 }), order('2026-11-10', 50, 0, { owed: 0 })]), dates, today)
  expect([r.ordered, r.stillToPlan, r.stillToDeliver, r.plan]).toEqual([350, 0, 0, 'full'])
})

test('something already shipped is part way, not None yet', () => {
  const r = dispatchRow(row([{ date: '2026-11-05', plannedUnits: 0, doneUnits: 700, shipped: true }]), orderRow([order('2026-11-05', 700, 700), order('2026-11-09', 500)]), dates, today)
  expect([r.planned, r.shipped, r.stillToPlan, r.plan]).toEqual([0, 700, 500, 'part'])
})

test('all shipped', () => {
  const r = dispatchRow(row([{ date: '2026-11-05', plannedUnits: 100, doneUnits: 100, shipped: true }]), orderRow([order('2026-11-10', 100, 100)]), dates, today)
  expect([r.ship, r.stillToDeliver, r.stillToPlan, r.missed]).toEqual(['allship', 0, 0, false])
})

test('a planned dispatch with no order still shows, with nothing owed', () => {
  const r = dispatchRow(row([{ date: '2026-11-09', plannedUnits: 40 }]), undefined, dates, today)
  expect([r.ordered, r.planned, r.stillToPlan]).toEqual([0, 40, 0])
})

test('the three-click sort', () => {
  const a = nextSort(null, 'ordered')
  expect(a).toEqual({ key: 'ordered', dir: 'desc' })
  const b = nextSort(a, 'ordered')
  expect(b).toEqual({ key: 'ordered', dir: 'asc' })
  expect(nextSort(b, 'ordered')).toBe(null)
  expect(nextSort(b, 'shipped')).toEqual({ key: 'shipped', dir: 'desc' })
})

test('the summary row: a channel filter totals its own orders, plans shared out earliest-due first', () => {
  const fc = order('2026-11-09', 1000, 600), bk = order('2026-11-09', 500, 100, { channelKey: 'B', channel: 'Blinkit' })
  const r = dispatchRow(row([{ date: '2026-11-09', plannedUnits: 800 }]), orderRow([fc, bk]), dates, today)
  expect(dispatchSummary([r], o => o.channelKey === 'F', true, today)).toMatchObject({ ordered: 1000, shipped: 600, stillToDeliver: 400, planned: 400, stillToPlan: 0, pctShipped: 60 })
  expect(dispatchSummary([r], () => true, false, today)).toMatchObject({ ordered: 1500, shipped: 700, stillToDeliver: 800, planned: 800, stillToPlan: 0, pctShipped: 47 })
})

test('family and name come from the order row (product setup), even when the grid does not carry the product', () => {
  // Blueberry, 2026-11-18: its only order this window had shipped in full, so the grid left it out — it must keep its family.
  const r = dispatchRow(undefined, { ...orderRow([order('2026-11-09', 50, 50)]), name: 'Blueberry Pancake', familyId: 'fam-pancakes' }, dates, today)
  expect([r.familyId, r.name]).toEqual(['fam-pancakes', 'Blueberry Pancake'])
})

test('a product with only planned dispatches (no order row) takes its family from the grid row', () => {
  const r = dispatchRow({ ...row([{ date: '2026-11-07', plannedUnits: 10 }]), familyId: 'fam-x' } as PlannerRow, undefined, dates, today)
  expect(r.familyId).toBe('fam-x')
})

test('open orders outside the loaded days count in the totals but in no day column; past due = owed before today', () => {
  const r = dispatchRow(row([{ date: '2026-11-07', plannedUnits: 100 }]), orderRow([
    order('2026-10-20', 80, 30, { outside: true }),    // weeks ago, still open: 50 owed
    order('2026-11-05', 40, 0),                         // yesterday, in the window
    order('2026-11-09', 100, 0),
    order('2026-11-30', 200, 0, { outside: true }),    // after the window
  ]), dates, today)
  expect([r.ordered, r.shipped, r.stillToDeliver, r.pastDue]).toEqual([420, 30, 390, 90])
  // 390 owed, 100 planned ahead: 290 still to plan, including the order after the window.
  expect(r.stillToPlan).toBe(290)
  expect(r.days.flatMap(d => d.dues).map(o => o.target)).toEqual(['2026-11-05', '2026-11-09'])
  expect(dispatchSummary([r], () => true, false, today).pastDue).toBe(90)
})

test('channel totals: the plan ahead goes to the earliest-due orders; a plan after a date cannot cover it, unless it is already past due', () => {
  const fc = order('2026-11-07', 300, 0, { key: 'fc' })                                          // due Sat
  const bk = order('2026-11-09', 200, 0, { key: 'bk', channelKey: 'B', channel: 'Blinkit' })   // due Mon
  const late = order('2026-11-04', 100, 40, { key: 'late', channelKey: 'B', channel: 'Blinkit' }) // past due, 60 owed
  // 250 planned Sat, 150 Mon. Past due takes first (60 of Sat), FC gets the other 190 of Sat (Mon is after its date),
  // Blinkit's Monday order gets Monday's 150.
  const r = dispatchRow(row([{ date: '2026-11-07', plannedUnits: 250 }, { date: '2026-11-09', plannedUnits: 150 }]), orderRow([fc, bk, late]), dates, today)
  expect(scopedTotals(r, o => o.channelKey === 'F', today)).toEqual({ ordered: 300, shipped: 0, planned: 190, stillToPlan: 110, stillToDeliver: 300, pastDue: 0 })
  expect(scopedTotals(r, o => o.channelKey === 'B', today)).toEqual({ ordered: 300, shipped: 40, planned: 210, stillToPlan: 50, stillToDeliver: 260, pastDue: 60 })
})

test('totals count open POs only, and plan from the server\'s whole plan ahead, so scrolling never changes them', () => {
  const closedDone = order('2026-11-05', 200, 200, { key: 'c', open: false, owed: 0 })   // shipped and closed: on its day, not in totals
  const live = order('2026-11-09', 300, 100, { key: 'l', open: true })                    // open, 200 owed
  const later = order('2026-12-20', 100, 0, { key: 'x', open: true, outside: true })      // open, far after the loaded days
  const or = { ...orderRow([closedDone, live, later]), ahead: [{ date: '2026-11-08', units: 150 }, { date: '2026-12-19', units: 100 }] }
  const r = dispatchRow(row([{ date: '2026-11-08', plannedUnits: 150 }]), or, dates, today)   // the grid holds the loaded day's plan too
  expect([r.ordered, r.shipped, r.stillToDeliver, r.planned, r.stillToPlan]).toEqual([400, 100, 300, 250, 50])
  // The closed order still shows its tag on its day.
  expect(r.days[1].dues.map(o => o.key)).toEqual(['c'])
})

test('tag colours: blue full, orange part by share, red overdue, grey closed with nothing, purple open — all on the due day', () => {
  const o = (target: string, ordered: number, shipped: number, extra: Partial<DispatchOrder> = {}) => order(target, ordered, shipped, extra)
  expect(tagTone(o('2026-11-09', 100, 100), today)).toBe('sent')
  expect(tagTone(o('2026-11-04', 100, 100), today)).toBe('sent')                   // shipped in full, past its day
  expect(tagTone(o('2026-11-09', 90, 70), today)).toBe('part-high')
  expect(tagTone(o('2026-11-09', 90, 40), today)).toBe('part-mid')
  expect(tagTone(o('2026-11-09', 90, 10), today)).toBe('part-low')
  expect(tagTone(o('2026-11-04', 90, 40), today)).toBe('overdue')                   // late and still owes, even part shipped
  expect(tagTone(o('2026-11-04', 90, 40, { owed: 0 }), today)).toBe('part-mid')      // closed after part went
  expect(tagTone(o('2026-11-04', 90, 0, { owed: 0 }), today)).toBe('closed')
  expect(tagTone(o('2026-11-09', 90, 0), today)).toBe('open')
  const r = dispatchRow(row([]), orderRow([o('2026-11-09', 100, 100, { shippedOn: '2026-11-05' })]), dates, today)
  expect(r.days.find(x => x.date === '2026-11-09')!.dues).toHaveLength(1)           // stays on its due day
})

test('a plan typed into a loaded day counts at once, over the server\'s copy; days not loaded keep the server\'s plan', () => {
  const server = { ...orderRow([order('2026-11-09', 300)]), ahead: [{ date: '2026-11-07', units: 50 }, { date: '2026-11-20', units: 40 }] }
  const r = dispatchRow(row([{ date: '2026-11-07', plannedUnits: 200 }]), server, dates, today)
  expect(r.planned).toBe(240)                 // 200 typed on the 7th (not the server's stale 50) + 40 on the 20th
  expect(r.days[5].dues[0].short).toBe(100)   // 300 due on the 9th, 200 planned by then
})
