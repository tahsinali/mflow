import { expect, test } from 'vitest'
import { packSheet, type PackLine } from './packSheet'

const line = (over: Partial<PackLine>): PackLine => ({ clientSku: 'c1', ourSku: 'A', name: 'Sharbati Atta', packSizeGrams: 1000, remaining: 0, mrp: 96, ...over })

test('a row per SKU, a column per PO, and totals both ways', () => {
  const s = packSheet([
    { poNumber: 'P1', brand: 'Blinkit', due: '2026-11-20', lines: [line({ remaining: 59 }), line({ clientSku: 'c2', ourSku: 'B', name: 'Jowar Flour', remaining: 15, mrp: 109 })] },
    { poNumber: 'P2', brand: 'Blinkit', due: '2026-11-26', lines: [line({ remaining: 25 })] },
  ])
  expect(s.rows.map(r => [r.name, r.mrp, r.qty, r.total])).toEqual([
    ['Jowar Flour · 1 kg', 109, [15, 0], 15],
    ['Sharbati Atta · 1 kg', 96, [59, 25], 84],
  ])
  expect(s.totals).toEqual([74, 25])
  expect(s.total).toBe(99)
})

test('nothing left to ship drops out; a PO with nothing left is named', () => {
  const s = packSheet([
    { poNumber: 'P1', brand: 'Blinkit', due: '2026-11-20', lines: [line({ remaining: 0 })] },
    { poNumber: 'P2', brand: 'Blinkit', due: '2026-11-26', lines: [line({ remaining: 4 })] },
  ])
  expect(s.rows.map(r => r.qty)).toEqual([[4]])
  expect(s.pos.map(p => p.poNumber)).toEqual(['P2'])
  expect(s.emptyPos).toEqual(['P1'])
})

test('the same product at two MRPs is two rows', () => {
  const s = packSheet([
    { poNumber: 'P1', brand: 'Blinkit', due: '2026-11-20', lines: [line({ remaining: 3, mrp: 96 })] },
    { poNumber: 'P2', brand: 'Zepto', due: '2026-11-20', lines: [line({ clientSku: 'z1', remaining: 2, mrp: 99 })] },
  ])
  expect(s.rows.map(r => [r.mrp, r.qty])).toEqual([[96, [3, 0]], [99, [0, 2]]])
})
