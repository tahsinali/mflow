import { test, expect } from 'vitest'
import { depreciationFor, sumDepreciation, type DepreciableAsset } from './services/depreciation'

// ₹120,000 cost, ₹0 salvage, 10y life → ₹1,000/month.
const A = (o: Partial<DepreciableAsset> = {}): DepreciableAsset => ({
  cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseMonth: '2026-01', disposedMonth: null, ...o,
})

test('purchase month → first full month of depreciation', () => {
  const d = depreciationFor(A(), '2026-01')
  expect(d.thisMonth).toBe(1000)
  expect(d.accumulated).toBe(1000)
  expect(d.bookValue).toBe(119000)
})

test('before purchase → zero', () => {
  expect(depreciationFor(A(), '2025-12')).toEqual({ thisMonth: 0, accumulated: 0, bookValue: 120000 })
})

test('mid-life accumulates linearly', () => {
  const d = depreciationFor(A(), '2026-12') // 12th month
  expect(d.thisMonth).toBe(1000)
  expect(d.accumulated).toBe(12000)
  expect(d.bookValue).toBe(108000)
})

test('final month tapers to hit the salvage floor exactly', () => {
  // 120 months of ₹1000 = ₹120,000 depreciable. Month 120 (2035-12) is the last.
  const last = depreciationFor(A(), '2035-12')
  expect(last.accumulated).toBe(120000)
  expect(last.bookValue).toBe(0)
  // Month 121 → fully written down, no further depreciation.
  const after = depreciationFor(A(), '2036-01')
  expect(after.thisMonth).toBe(0)
  expect(after.accumulated).toBe(120000)
})

test('salvage value floors the depreciable base', () => {
  const d = depreciationFor(A({ cost: 100000, salvageValue: 40000, usefulLifeYears: 5 }), '2026-01')
  expect(d.thisMonth).toBe(1000) // (100000-40000)/60
})

test('disposed-this-month still depreciates a full month; later months are zero', () => {
  const a = A({ disposedMonth: '2026-06' })
  expect(depreciationFor(a, '2026-06').thisMonth).toBe(1000)
  expect(depreciationFor(a, '2026-06').accumulated).toBe(6000)
  expect(depreciationFor(a, '2026-07').thisMonth).toBe(0)
  expect(depreciationFor(a, '2026-07').accumulated).toBe(6000) // frozen at disposal
})

test('sumDepreciation adds across assets', () => {
  const s = sumDepreciation([A(), A({ cost: 240000 })], '2026-01') // 1000 + 2000
  expect(s.thisMonth).toBe(3000)
  expect(s.accumulated).toBe(3000)
  expect(s.bookValue).toBe(120000 + 240000 - 3000)
})
