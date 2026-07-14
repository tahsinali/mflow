import { test } from 'vitest'
import assert from 'assert'
import { allocateDraws, type Draw, type MaterialSpec } from './services/stockoutForecast'

const d = (iso: string, qty: number, po = 'PO-1'): Draw =>
  ({ inputId: 'x', category: 'grain', qty, dueDate: new Date(iso), poNumber: po })
const mat = (onHand: number): MaterialSpec =>
  ({ inputId: 'x', name: 'X', category: 'grain', typeLabel: 'raw grain', onHand, floor: 0, leadTimeDays: 4 })

test('on-hand covers every draw → no shortfall', () => {
  const allocs = allocateDraws(new Map([['x', [d('2026-07-14', 200), d('2026-07-16', 300)]]]), [mat(1000)])
  assert.equal(allocs.length, 2)
  assert.ok(allocs.every(a => a.shortfall === 0))
})

test('shared pool served in dispatch-date order; the later PO loses the race', () => {
  // on-hand 250; PO-A (14th) needs 200, PO-B (16th) needs 100. A is served first (50 left), B short 50.
  const allocs = allocateDraws(
    new Map([['x', [d('2026-07-16', 100, 'PO-B'), d('2026-07-14', 200, 'PO-A')]]]),
    [mat(250)],
  )
  const a = allocs.find(x => x.poNumber === 'PO-A')!
  const b = allocs.find(x => x.poNumber === 'PO-B')!
  assert.equal(a.allocated, 200)
  assert.equal(a.shortfall, 0)
  assert.equal(b.allocated, 50)
  assert.equal(b.shortfall, 50) // the later-dispatch PO is the one that can't be filled
})

test('a single PO short from the start reports the full gap', () => {
  const allocs = allocateDraws(new Map([['x', [d('2026-07-18', 300, 'PO-C')]]]), [mat(74)])
  assert.equal(allocs[0].allocated, 74)
  assert.equal(allocs[0].shortfall, 226)
})
