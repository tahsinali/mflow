import { test } from 'vitest'
import assert from 'assert'
import { classifyLine } from './services/deliveryOutcome'

test('fully shipped by due → on-time', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 100, finalDispatched: 100, poExpired: false }), { onTime: true, reason: null })
})
test('expired PO not fully shipped → expired', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 40, finalDispatched: 60, poExpired: true }), { onTime: false, reason: 'expired' })
})
test('shipped in full but after due → late', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 50, finalDispatched: 100, poExpired: false }), { onTime: false, reason: 'late' })
})
test('never fully shipped, not expired → short', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 30, finalDispatched: 70, poExpired: false }), { onTime: false, reason: 'short' })
})
