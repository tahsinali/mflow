import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { computeDailyReview } from './services/dailyReview'

test('skeleton payload has all three sections, empty', async () => {
  await connectDB()
  const p = await computeDailyReview('org-x', { now: new Date('2026-07-12T03:00:00Z') })
  assert.ok(typeof p.date === 'string')
  assert.equal(p.production.throughput24h.length, 6) // 6 zeroed tiles for an empty org
  assert.deepEqual(p.production.orders, [])
  assert.deepEqual(p.production.allOpenByProduct, [])
  assert.deepEqual(p.outcome7d.lagged, [])
  assert.deepEqual(p.risks.coverage, [])
  assert.deepEqual(p.risks.uncoverablePos, [])
  assert.equal(p.value, undefined) // units-led by default
})

test('value block attached only when includeValue', async () => {
  await connectDB()
  const p = await computeDailyReview('org-x', { includeValue: true, now: new Date('2026-07-12T03:00:00Z') })
  assert.deepEqual(p.value, { currency: 'INR' })
})

test('computeDailyReview includes coverage arrays from the engine', async () => {
  await connectDB()
  const p = await computeDailyReview('empty-org-stockout', { now: new Date('2026-07-12T03:00:00Z') })
  assert.ok(Array.isArray(p.risks.coverage))
  assert.ok(Array.isArray(p.risks.uncoverablePos))
})

test('computeDailyReview populates production section arrays', async () => {
  await connectDB()
  const p = await computeDailyReview('empty-prod-org', { now: new Date('2026-07-12T12:00:00Z') })
  assert.equal(p.production.throughput24h.length, 6) // milled, sieved, batch_coded, labeled, packed, dispatched
  assert.ok(Array.isArray(p.production.orders))
  assert.ok(Array.isArray(p.production.allOpenByProduct))
})

test('computeDailyReview populates outcome7d shape', async () => {
  await connectDB()
  const p = await computeDailyReview('empty-outcome-org', { now: new Date('2026-07-12T12:00:00Z') })
  assert.equal(p.outcome7d.sparkline7d.length, 7)
  assert.ok(Array.isArray(p.outcome7d.lagged))
  assert.equal(p.outcome7d.onTimeRate, null) // no due lines → null
})
