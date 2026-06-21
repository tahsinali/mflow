import { test } from 'vitest'
import assert from 'assert'
import { computePoTotals } from './services/poTotals'

test('computePoTotals: intra-state split, line + grand totals, words', () => {
  // same state (29 == 29) → CGST+SGST
  const r = computePoTotals(
    [{ name: 'Wheat', hsn: '1001', qty: 100, unitCost: 25, gstRate: 5 }],
    '29ABCDE1234F1Z5', '29WXYZ5678G1Z2',
  )
  assert.equal(r.mode, 'intra')
  const ln = r.lines[0]
  assert.equal(ln.taxable, 2500)
  assert.equal(ln.cgst, 62.5)
  assert.equal(ln.sgst, 62.5)
  assert.equal(ln.igst, 0)
  assert.equal(ln.total, 2625)
  assert.equal(r.grandTotal, 2625)
  assert.equal(typeof r.amountWords, 'string')
})

test('computePoTotals: inter-state → IGST; missing price → zeros', () => {
  const r = computePoTotals(
    [{ name: 'Maize', qty: 10, unitCost: 30, gstRate: 5 }, { name: 'Additive', qty: 5 }],
    '29ABCDE1234F1Z5', '07WXYZ5678G1Z2',
  )
  assert.equal(r.mode, 'inter')
  assert.equal(r.lines[0].igst, 15)        // 300 * 5%
  assert.equal(r.lines[1].taxable, 0)      // no unitCost → 0
  assert.equal(r.lines[1].total, 0)
  assert.equal(r.grandTotal, 315)
})
