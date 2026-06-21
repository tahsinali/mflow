import { test } from 'vitest'
import assert from 'assert'
import { reconcile } from './services/grnReconcile'

test('grn reconcile: match/short/excess/not_received and value variance', () => {
  const lines = [
    { clientSku: 'A', dispatchedUnits: 100, unitSellPrice: 10, gstRate: 18 },
    { clientSku: 'B', dispatchedUnits: 50, unitSellPrice: 20, gstRate: 18 },
  ]
  // A received in full; B short by 10.
  const r = reconcile(lines, [{ clientSku: 'A', receivedQty: 100 }, { clientSku: 'B', receivedQty: 40 }], 'intra')

  assert.equal(r.lines[0].qtyStatus, 'match')
  assert.equal(r.lines[1].qtyStatus, 'short')
  assert.equal(r.lines[1].receivedUnits, 40)
  // A: taxable 1000 + 18% = 1180 invoiced & received → variance 0
  assert.equal(r.lines[0].invoicedValue, 1180)
  assert.equal(r.lines[0].valueVariance, 0)
  // B: invoiced 50*20=1000 +18% =1180; received 40*20=800 +18% =944; variance 236
  assert.equal(r.lines[1].invoicedValue, 1180)
  assert.equal(r.lines[1].receivedValue, 944)
  assert.equal(r.lines[1].valueVariance, 236)
  assert.equal(r.totalValueVariance, 236)
  assert.equal(r.hasDiscrepancy, true)

  // excess + not_received classification
  const r2 = reconcile(
    [{ clientSku: 'A', dispatchedUnits: 10, unitSellPrice: 5, gstRate: 0 }, { clientSku: 'B', dispatchedUnits: 5, unitSellPrice: 5, gstRate: 0 }],
    [{ clientSku: 'A', receivedQty: 12 }], 'intra')
  assert.equal(r2.lines[0].qtyStatus, 'excess')
  assert.equal(r2.lines[1].qtyStatus, 'not_received')
  assert.equal(r2.lines[1].receivedUnits, 0)
})
