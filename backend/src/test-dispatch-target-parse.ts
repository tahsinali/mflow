import { test } from 'vitest'
import assert from 'assert'
import { parseDispatchTarget } from './routes/po'

test('date-only dispatch target anchors to 1:00 PM IST (07:30 UTC)', () => {
  const d = parseDispatchTarget('2026-07-06')
  assert.equal(d.toISOString(), '2026-07-06T07:30:00.000Z') // 13:00 IST = 07:30 UTC
})

test('a timed ISO passes through unchanged', () => {
  const d = parseDispatchTarget('2026-07-06T10:00:00+05:30')
  assert.equal(d.toISOString(), '2026-07-06T04:30:00.000Z')
})
