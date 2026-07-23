import { test, expect } from 'vitest'
import { buildCashflow, type FlowEntry } from './services/cashflow'

const NOW = new Date('2026-07-16T06:00:00.000Z') // Thu 16 Jul, 11:30 IST → IST week starts Mon 13 Jul

test('buckets into weeks; running = opening + cumulative net; committed + overdue kept separate', () => {
  const entries: FlowEntry[] = [
    { type: 'receivable', status: 'open', amount: 100, dueDate: new Date('2026-07-10') }, // overdue
    { type: 'payable',    status: 'open', amount: 40,  dueDate: new Date('2026-07-08') }, // overdue
    { type: 'receivable', status: 'open', amount: 300, dueDate: new Date('2026-07-17') }, // week 0
    { type: 'payable',    status: 'open', amount: 450, dueDate: new Date('2026-07-18') }, // week 0
    { type: 'receivable', status: 'open', amount: 210, dueDate: new Date('2026-07-22') }, // week 1
    { type: 'payable',    status: 'committed', amount: 999, dueDate: null },              // pipeline
    { type: 'receivable', status: 'settled', amount: 500, dueDate: new Date('2026-07-17') }, // ignored
  ]
  const cf = buildCashflow(entries, { balance: 1000, asOf: NOW }, NOW, 3)
  expect(cf.overdue).toEqual({ in: 100, out: 40 })
  expect(cf.committed).toBe(999)
  expect(cf.totals).toEqual({ arOutstanding: 100 + 300 + 210, apDue: 40 + 450 })
  expect(cf.weeks).toHaveLength(3)
  expect(cf.weeks[0]).toMatchObject({ in: 300, out: 450, net: -150, running: 850 })  // 1000 - 150
  expect(cf.weeks[1]).toMatchObject({ in: 210, out: 0, net: 210, running: 1060 })    // 850 + 210
  expect(cf.weeks[2]).toMatchObject({ in: 0, out: 0, net: 0, running: 1060 })
  expect(cf.currentBalance).toBe(1000)            // no expenses → current == opening
  expect(cf.expenseSpentSinceAnchor).toBe(0)
})

test('settled expenses logged after the anchor decrement the current balance and every running figure', () => {
  const entries: FlowEntry[] = [
    { type: 'receivable', status: 'open', amount: 300, dueDate: new Date('2026-07-17') }, // week 0
    // Paid from the business account AFTER the anchor date → decrements current cash.
    { type: 'payable', status: 'settled', amount: 200, dueDate: null, sourceKind: 'expense', settledAt: new Date('2026-07-17') },
    // Paid BEFORE the anchor → already baked into the opening balance, ignored.
    { type: 'payable', status: 'settled', amount: 999, dueDate: null, sourceKind: 'expense', settledAt: new Date('2026-07-01') },
    // A settled reimbursement/PO is NOT an expense → ignored (reconciled into opening balance).
    { type: 'payable', status: 'settled', amount: 750, dueDate: null, sourceKind: 'reimbursement', settledAt: new Date('2026-07-17') },
  ]
  const cf = buildCashflow(entries, { balance: 1000, asOf: NOW }, NOW, 2)
  expect(cf.expenseSpentSinceAnchor).toBe(200)
  expect(cf.currentBalance).toBe(800)                                   // 1000 − 200
  expect(cf.weeks[0]).toMatchObject({ in: 300, out: 0, net: 300, running: 1100 }) // 800 + 300
})

test('expected recurring drafts seed the projection as upcoming outflows (overdue if past)', () => {
  const cf = buildCashflow([], { balance: 1000, asOf: NOW }, NOW, 3, [
    { amount: 500, date: new Date('2026-07-18') }, // week 0 out
    { amount: 200, date: new Date('2026-07-23') }, // week 1 out
    { amount: 90,  date: new Date('2026-07-09') }, // before window → overdue out
  ])
  expect(cf.overdue.out).toBe(90)
  expect(cf.weeks[0]).toMatchObject({ out: 500, net: -500, running: 500 })   // 1000 − 500
  expect(cf.weeks[1]).toMatchObject({ out: 200, net: -200, running: 300 })   // 500 − 200
})
