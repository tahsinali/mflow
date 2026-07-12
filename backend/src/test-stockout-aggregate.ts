import { test } from 'vitest'
import assert from 'assert'
import { aggregateStockoutForecast, type DemandLine, type MaterialSpec } from './services/stockoutForecast'

const today = new Date('2026-07-12T00:00:00Z')

test('produces one row per material, worst (red) first, greens last', () => {
  const demands: DemandLine[] = [
    { poNumber: 'PO-A', dueDate: new Date('2026-07-14'), remainingUnits: 300, packSizeGrams: 1000,
      recipe: [{ inputId: 'wheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 1 }], bomLines: [{ inputId: 'pouch', qtyPerUnit: 1 }] },
  ]
  const materials: MaterialSpec[] = [
    { inputId: 'wheat', name: 'Wheat', category: 'grain', typeLabel: 'raw grain', onHand: 100, floor: 0, leadTimeDays: 5 }, // needs 300, breaches 14th (2d) ≤ lead 5 → red
    { inputId: 'pouch', name: 'Pouch', category: 'packing', typeLabel: 'front label', onHand: 10000, floor: 0, leadTimeDays: 7 }, // plenty → green
  ]
  const rows = aggregateStockoutForecast({ demands, materials, today })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].inputId, 'wheat')
  assert.equal(rows[0].color, 'red')
  assert.equal(rows[0].triggerPo, 'PO-A')
  assert.equal(rows[0].breachDate, new Date('2026-07-14').toISOString())
  assert.equal(rows[1].inputId, 'pouch')
  assert.equal(rows[1].color, 'green')
  assert.equal(rows[1].breachDate, null)
})
