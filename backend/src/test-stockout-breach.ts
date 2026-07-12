import { test } from 'vitest'
import assert from 'assert'
import { computeBreach, type Draw } from './services/stockoutForecast'

const today = new Date('2026-07-12T00:00:00Z')
const d = (iso: string, qty: number, po = 'PO-1'): Draw =>
  ({ inputId: 'x', category: 'grain', qty, dueDate: new Date(iso), poNumber: po })

test('no breach when on-hand covers all draws → green', () => {
  const r = computeBreach(1000, 0, [d('2026-07-14', 200), d('2026-07-16', 300)], 4, today)
  assert.equal(r.color, 'green')
  assert.equal(r.breachDate, null)
})

test('breach inside lead time is red; names the triggering PO + day', () => {
  // on-hand 250, floor 0; draw 200 on 14th (bal 50), 100 on 16th (bal -50 → breach)
  const r = computeBreach(250, 0, [d('2026-07-16', 100, 'PO-B'), d('2026-07-14', 200, 'PO-A')], 4, today)
  assert.equal(r.breachDate!.toISOString(), '2026-07-16T00:00:00.000Z') // draws sorted by date
  assert.equal(r.daysToBreach, 4)
  assert.equal(r.color, 'red')      // 4 <= leadTime 4
  assert.equal(r.triggerPo, 'PO-B')
})

test('breach beyond lead time is amber', () => {
  const r = computeBreach(250, 0, [d('2026-07-20', 300)], 4, today) // 8 days out, lead 4
  assert.equal(r.daysToBreach, 8)
  assert.equal(r.color, 'amber')
})

test('breach against a non-zero floor', () => {
  const r = computeBreach(100, 60, [d('2026-07-14', 50)], 2, today) // bal 50 < floor 60 → breach
  assert.equal(r.breachDate!.toISOString(), '2026-07-14T00:00:00.000Z')
  assert.equal(r.color, 'red') // 2 <= 2
})
