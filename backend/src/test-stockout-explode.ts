import { test } from 'vitest'
import assert from 'assert'
import { explodeDemand, type DemandLine } from './services/stockoutForecast'

const base = { poNumber: 'PO-1', dueDate: new Date('2026-07-15T00:00:00Z') }

test('grain uses remainingUnits+yield; each packing material uses its own stage-netted unitsNeeding', () => {
  const line: DemandLine = {
    ...base, remainingUnits: 200, packSizeGrams: 1000, // 200 units × 1kg = 200 kg finished
    recipe: [{ inputId: 'g1', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 0.8 }],
    // label already coded on 60 units (unitsNeeding 140), pouch packed on 200 (unitsNeeding 200)
    bomLines: [{ inputId: 'pouch1', qtyPerUnit: 1, unitsNeeding: 200 }, { inputId: 'label1', qtyPerUnit: 2, unitsNeeding: 140 }],
  }
  const draws = explodeDemand(line)
  const grain = draws.find(d => d.inputId === 'g1')!
  assert.equal(grain.category, 'grain')
  assert.equal(grain.qty, 250) // 200 kg / 0.8 yield
  assert.equal(draws.find(d => d.inputId === 'pouch1')!.qty, 200) // 200 × 1
  assert.equal(draws.find(d => d.inputId === 'label1')!.qty, 280) // 140 × 2 — netted by its OWN stage, not remainingUnits
  assert.equal(grain.dueDate.getTime(), base.dueDate.getTime())
})

test('repack/additive components split by fraction, no yield', () => {
  const line: DemandLine = {
    ...base, remainingUnits: 100, packSizeGrams: 500, // 50 kg finished
    recipe: [
      { inputId: 'r1', category: 'repack', fraction: 0.9, appliesYield: false, yieldPct: 1 },
      { inputId: 'a1', category: 'additive', fraction: 0.1, appliesYield: false, yieldPct: 1 },
    ],
    bomLines: [],
  }
  const draws = explodeDemand(line)
  assert.equal(draws.find(d => d.inputId === 'r1')!.qty, 45) // 50 × 0.9
  assert.equal(draws.find(d => d.inputId === 'a1')!.qty, 5)  // 50 × 0.1
})
