import { test } from 'vitest'
import assert from 'assert'
import { computeDailyReview } from './services/dailyReview'

test('skeleton payload has all three sections, empty', async () => {
  const p = await computeDailyReview('org-x', { now: new Date('2026-07-12T03:00:00Z') })
  assert.ok(typeof p.date === 'string')
  assert.deepEqual(p.production.throughput24h, [])
  assert.deepEqual(p.production.orders, [])
  assert.deepEqual(p.production.allOpenByProduct, [])
  assert.deepEqual(p.outcome7d.lagged, [])
  assert.deepEqual(p.risks.stockouts, [])
  assert.equal(p.value, undefined) // units-led by default
})

test('value block attached only when includeValue', async () => {
  const p = await computeDailyReview('org-x', { includeValue: true, now: new Date('2026-07-12T03:00:00Z') })
  assert.deepEqual(p.value, { currency: 'INR' })
})
