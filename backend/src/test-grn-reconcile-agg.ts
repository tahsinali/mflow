import { test, expect } from 'vitest'
import { aggregateDispatched, aggregateReceived, reconcile } from './services/grnReconcile'

test('aggregateDispatched: same SKU across two loads sums to one line', () => {
  const out = aggregateDispatched([
    { clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
    { clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
  ], 'sku')
  expect(out.length).toBe(1)
  expect(out[0].dispatchedUnits).toBe(70)
})

test('PO-level reconcile: split-SKU PO fully received shows match, no discrepancy', () => {
  const dispatched = aggregateDispatched([
    { clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
    { clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
  ], 'sku')
  const received = aggregateReceived([{ clientSku: 'S1', receivedQty: 70, po: 'PO1' }], 'sku')
  const recon = reconcile(dispatched, received, 'inter', 'sku')
  expect(recon.hasDiscrepancy).toBe(false)
  expect(recon.lines[0].receivedUnits).toBe(70)
  expect(recon.lines[0].qtyStatus).toBe('match')
})
