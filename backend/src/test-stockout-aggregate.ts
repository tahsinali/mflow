import { test } from 'vitest'
import assert from 'assert'
import { aggregateCoverage, type DemandLine, type MaterialSpec } from './services/stockoutForecast'

test('per-material rollup: short first, then below-floor, then ok', () => {
  const demands: DemandLine[] = [
    { poNumber: 'PO-A', dueDate: new Date('2026-07-14'), remainingUnits: 300, packSizeGrams: 1000,
      recipe: [{ inputId: 'wheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 1 }], bomLines: [{ inputId: 'pouch', qtyPerUnit: 1, unitsNeeding: 300 }] },
  ]
  const materials: MaterialSpec[] = [
    { inputId: 'wheat', name: 'Wheat', category: 'grain', typeLabel: 'raw grain', onHand: 100, floor: 0, leadTimeDays: 5 }, // needs 300, only 100 → short 200
    { inputId: 'pouch', name: 'Pouch', category: 'packing', typeLabel: 'front label', onHand: 10000, floor: 0, leadTimeDays: 7 }, // plenty → ok
  ]
  const { materials: rows } = aggregateCoverage({ demands, materials })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].inputId, 'wheat')
  assert.equal(rows[0].status, 'short')
  assert.equal(rows[0].committed, 300)
  assert.equal(rows[0].shortfall, 200)
  assert.deepEqual(rows[0].shortedPos, ['PO-A'])
  assert.equal(rows[1].inputId, 'pouch')
  assert.equal(rows[1].status, 'ok')
  assert.equal(rows[1].shortfall, 0)
})

test('below_floor: orders are coverable but doing so dips under the safety floor', () => {
  const demands: DemandLine[] = [
    { poNumber: 'PO-A', dueDate: new Date('2026-07-14'), remainingUnits: 40, packSizeGrams: 1000,
      recipe: [{ inputId: 'wheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 1 }], bomLines: [] },
  ]
  const materials: MaterialSpec[] = [
    { inputId: 'wheat', name: 'Wheat', category: 'grain', typeLabel: 'raw grain', onHand: 100, floor: 80, leadTimeDays: 5 }, // 100−40=60 < floor 80
  ]
  const { materials: rows } = aggregateCoverage({ demands, materials })
  assert.equal(rows[0].status, 'below_floor')
  assert.equal(rows[0].shortfall, 0)
})

test('per-PO rollup: an unfulfillable PO lists its short materials', () => {
  const demands: DemandLine[] = [
    { poNumber: 'PO-117424', dueDate: new Date('2026-07-18'), remainingUnits: 274, packSizeGrams: 100,
      recipe: [], bomLines: [{ inputId: 'label', qtyPerUnit: 1, unitsNeeding: 274 }] },
  ]
  const materials: MaterialSpec[] = [
    { inputId: 'label', name: 'Guntur Chili 100g', category: 'packing', typeLabel: 'front label', onHand: 74, floor: 100, leadTimeDays: 2 },
  ]
  const { pos } = aggregateCoverage({ demands, materials })
  assert.equal(pos.length, 1)
  assert.equal(pos[0].poNumber, 'PO-117424')
  assert.equal(pos[0].fulfillable, false)
  assert.equal(pos[0].shortLines.length, 1)
  assert.equal(pos[0].shortLines[0].name, 'Guntur Chili 100g')
  assert.equal(pos[0].shortLines[0].required, 274)
  assert.equal(pos[0].shortLines[0].shortfall, 200)
})
