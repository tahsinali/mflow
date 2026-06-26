import { test } from 'vitest'
import assert from 'assert'
import { reconcile, grnMatchStrategy } from './services/grnReconcile'

test('grn match strategy: NOICE/Moksh is SKU-only, others are SKU+batch', () => {
  assert.equal(grnMatchStrategy('29AAPCM0407K1Z7'), 'sku')      // NOICE / Moksh
  assert.equal(grnMatchStrategy('29AANCR7941R1Z5'), 'sku_batch') // anyone else
  assert.equal(grnMatchStrategy(undefined), 'sku_batch')
})

test('grn reconcile: differing batch codes — strict blocks the match (→0), SKU-only matches', () => {
  // Real NOICE case: SKU matches (783207=783207) but the client GRN carries its own lot number.
  const lines = [{ clientSku: '783207', batchCode: 'RFB26F2603', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }]
  const grn = [{ clientSku: '783207', batchCode: 'MBF001113285', receivedQty: 30 }]

  // Strict (default) — batch codes differ → not matched → received 0 (the bug Tahsin hit).
  const strict = reconcile(lines, grn, 'intra', 'sku_batch')
  assert.equal(strict.lines[0].receivedUnits, 0)
  assert.equal(strict.totalReceivedValue, 0)

  // SKU-only — matches on item code, ignores the lot number → received 30, value > 0.
  const sku = reconcile(lines, grn, 'intra', 'sku')
  assert.equal(sku.lines[0].receivedUnits, 30)
  assert.equal(sku.lines[0].qtyStatus, 'match')
  assert.ok(sku.totalReceivedValue > 0)
})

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
