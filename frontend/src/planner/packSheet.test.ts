import { expect, test } from 'vitest'
import { packSheet, type PackLine } from './packSheet'

const line = (over: Partial<PackLine>): PackLine => ({ clientSku: 'c1', ourSku: 'A', name: 'Sharbati Atta', packSizeGrams: 1000, remaining: 0, mrp: 96, ...over })

test('a row per SKU, a column per PO, and totals both ways', () => {
  const s = packSheet([
    { poNumber: 'P1', brand: 'Blinkit', due: '2026-11-20', lines: [line({ remaining: 59 }), line({ clientSku: 'c2', ourSku: 'B', name: 'Jowar Flour', remaining: 15, mrp: 109 })] },
    { poNumber: 'P2', brand: 'Blinkit', due: '2026-11-26', lines: [line({ remaining: 25 })] },
  ])
  expect(s.rows.map(r => [r.name, r.mrp, r.qty, r.total])).toEqual([
    ['Sharbati Atta · 1 kg', 96, [59, 25], 84],
    ['Jowar Flour · 1 kg', 109, [15, 0], 15],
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

test('kg per PO and in all from the pack sizes; packs with no pack size are counted apart', () => {
  const s = packSheet([
    { poNumber: 'P1', brand: 'Noice', due: '2026-11-27', lines: [line({ remaining: 10 }), line({ clientSku: 'c2', ourSku: 'B', packSizeGrams: 500, remaining: 3 }), line({ clientSku: 'c3', ourSku: 'C', packSizeGrams: null, remaining: 4 })] },
    { poNumber: 'P2', brand: 'Noice', due: '2026-11-27', lines: [line({ clientSku: 'c2', ourSku: 'B', packSizeGrams: 500, remaining: 5 })] },
  ])
  expect(s.kg).toEqual([11.5, 2.5])
  expect(s.totalKg).toBe(14)
  expect(s.unsized).toEqual([4, 0])
  expect(s.totalUnsized).toBe(4)
})

test('a PO packs what is invoiced plus what is still to ship, so a fully invoiced PO still has a column', () => {
  const s = packSheet([
    { poNumber: 'NEW', brand: 'Blinkit', due: '2026-12-02', lines: [line({ remaining: 50 })] },
    { poNumber: 'PART', brand: 'Blinkit', due: '2026-12-02', lines: [line({ shipped: 30, remaining: 20 })] },
    { poNumber: 'FULL', brand: 'Blinkit', due: '2026-12-02', lines: [line({ shipped: 50, remaining: 0 })] },
  ])
  expect(s.pos.map(p => p.poNumber)).toEqual(['NEW', 'PART', 'FULL'])
  expect(s.totals).toEqual([50, 50, 50])
  expect(s.kg).toEqual([50, 50, 50])
  expect(s.emptyPos).toEqual([])
})

test('rows run biggest total first, on one PO or many; ties fall back to name', () => {
  const one = packSheet([
    { poNumber: 'P1', brand: 'Firstclub', due: '2026-12-08', lines: [
      line({ ourSku: 'A', name: 'Atta', remaining: 5 }), line({ clientSku: 'c2', ourSku: 'B', name: 'Besan', remaining: 40 }),
      line({ clientSku: 'c3', ourSku: 'C', name: 'Chana', remaining: 12 })] },
  ])
  expect(one.rows.map(r => r.total)).toEqual([40, 12, 5])

  const many = packSheet([
    { poNumber: 'P1', brand: 'Firstclub', due: '2026-12-08', lines: [line({ ourSku: 'A', name: 'Atta', remaining: 30 }), line({ clientSku: 'c2', ourSku: 'B', name: 'Besan', remaining: 20 })] },
    { poNumber: 'P2', brand: 'Firstclub', due: '2026-12-09', lines: [line({ clientSku: 'c2', ourSku: 'B', name: 'Besan', remaining: 15 }), line({ clientSku: 'c3', ourSku: 'C', name: 'Chana', remaining: 30 })] },
  ])
  // Besan 35 leads although neither PO's own Besan is its biggest line; Atta and Chana tie on 30 and go by name.
  expect(many.rows.map(r => [r.name, r.total])).toEqual([['Besan · 1 kg', 35], ['Atta · 1 kg', 30], ['Chana · 1 kg', 30]])
})
