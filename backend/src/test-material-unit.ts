import { describe, it, expect } from 'vitest'
import { canonicalUnit } from './routes/rawMaterials'

describe('canonicalUnit — materials are kg or L only', () => {
  it('folds kg / litre spellings', () => {
    for (const u of ['kg', 'Kg', 'KG', ' kg ', '', undefined, null]) expect(canonicalUnit(u)).toBe('kg')
    for (const u of ['L', 'l', 'ltr', 'Litre', 'liter']) expect(canonicalUnit(u)).toBe('L')
  })
  it('refuses grams, ml and counts', () => {
    for (const u of ['g', 'gm', 'ml', 'pcs', 'units']) expect(canonicalUnit(u)).toBeNull()
  })
})
