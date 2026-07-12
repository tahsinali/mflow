import { test } from 'vitest'
import assert from 'assert'
import { buildOutcome7d, type EnrichedLine } from './services/deliveryOutcome'

const now = new Date('2026-07-12T06:00:00Z') // 11:30 IST Jul 12
const line = (o: Partial<EnrichedLine>): EnrichedLine => ({
  customer: 'Moksh', product: 'Sharbati 1kg', dueDate: new Date('2026-07-11T06:00:00Z'),
  qty: 100, packSizeGrams: 1000, dispatchedByDue: 100, finalDispatched: 100, poExpired: false, ...o,
})

test('rate counts on-time lines; kg-weights by pack size', () => {
  const lines = [
    line({}),                                                   // on-time, 100kg
    line({ dispatchedByDue: 0, finalDispatched: 50, qty: 200, packSizeGrams: 1000 }), // short, 200kg
  ]
  const o = buildOutcome7d(lines, now)
  assert.equal(o.lines.total, 2)
  assert.equal(o.lines.onTime, 1)
  assert.equal(o.onTimeRate, 50)                 // 1 of 2
  assert.equal(o.onTimeRateKg, 33)               // 100 on-time of 300 kg → 33%
  assert.equal(o.sparkline7d.length, 7)
})

test('lagged list carries reason + gapKg, worst-first', () => {
  const lines = [
    line({ product: 'A', dispatchedByDue: 0, finalDispatched: 20, qty: 100, packSizeGrams: 1000 }), // short, gap 80kg
    line({ product: 'B', dispatchedByDue: 0, finalDispatched: 100, qty: 100, packSizeGrams: 1000 }), // late, gap 0
  ]
  const o = buildOutcome7d(lines, now)
  assert.equal(o.lagged.length, 2)
  assert.equal(o.lagged[0].product, 'A')         // bigger gap first
  assert.equal(o.lagged[0].reason, 'short')
  assert.equal(o.lagged[0].gapKg, 80)
  assert.equal(o.lagged[1].reason, 'late')
  assert.equal(o.lagged[1].gapKg, 0)
})
