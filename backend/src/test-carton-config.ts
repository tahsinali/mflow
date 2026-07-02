import { test } from 'vitest'
import assert from 'assert'
import { reconcileCartons } from './services/cartonConfig'

test('reconcileCartons: exact fit is ok', () => {
  // 30 pouches, 15/carton -> 2 cartons exactly
  assert.deepEqual(reconcileCartons(30, 2, 15), { status: 'ok', expectedCartons: 2 })
})

test('reconcileCartons: a partial last carton is allowed', () => {
  // 31 pouches, 15/carton -> 2.06 -> 2 or 3 cartons both ok
  assert.equal(reconcileCartons(31, 2, 15).status, 'ok')
  assert.equal(reconcileCartons(31, 3, 15).status, 'ok')
})

test('reconcileCartons: a full carton off is a mismatch', () => {
  // 30 pouches, 15/carton -> expected 2; entering 4 is a mismatch (2 cartons unaccounted)
  const r = reconcileCartons(30, 4, 15)
  assert.equal(r.status, 'mismatch')
  assert.equal(r.expectedCartons, 2)
  assert.equal(reconcileCartons(30, 0, 15).status, 'mismatch')
})

test('reconcileCartons: no config -> unknown (cannot check)', () => {
  assert.deepEqual(reconcileCartons(30, 2, null), { status: 'unknown', expectedCartons: null })
  assert.deepEqual(reconcileCartons(30, 2, 0), { status: 'unknown', expectedCartons: null })
})
