import { test, expect } from 'vitest'
import { sanitizeAssetInput, assetToDepreciable } from './services/fixedAssets'

test('sanitizeAssetInput accepts a valid asset and coerces types', () => {
  const r = sanitizeAssetInput({ name: '  Stone mill #2 ', cost: '120000', usefulLifeYears: 10, purchaseDate: '2026-01-15', salvageValue: '0', notes: 'granite' })
  expect(r).not.toBeNull()
  expect(r!.name).toBe('Stone mill #2')
  expect(r!.cost).toBe(120000)
  expect(r!.usefulLifeYears).toBe(10)
  expect(r!.purchaseDate.getUTCFullYear()).toBe(2026)
})

test('sanitizeAssetInput rejects missing/invalid required fields', () => {
  expect(sanitizeAssetInput({ cost: 1, usefulLifeYears: 1, purchaseDate: '2026-01-01' })).toBeNull() // no name
  expect(sanitizeAssetInput({ name: 'x', cost: -5, usefulLifeYears: 1, purchaseDate: '2026-01-01' })).toBeNull() // cost < 0
  expect(sanitizeAssetInput({ name: 'x', cost: 1, usefulLifeYears: 0, purchaseDate: '2026-01-01' })).toBeNull() // life 0
  expect(sanitizeAssetInput({ name: 'x', cost: 1, usefulLifeYears: 1, purchaseDate: 'not-a-date' })).toBeNull()
})

test('assetToDepreciable maps dates to IST months', () => {
  const d = assetToDepreciable({ cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseDate: new Date('2026-01-15T00:00:00+05:30'), disposedDate: null })
  expect(d).toMatchObject({ cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseMonth: '2026-01', disposedMonth: null })
})
