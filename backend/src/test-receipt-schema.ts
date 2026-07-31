// backend/src/test-receipt-schema.ts
import { describe, it, expect } from 'vitest'
import MaterialPO from './models/MaterialPO'
import RawMaterialLedger from './models/RawMaterialLedger'

describe('receipt self-describing schema', () => {
  it('accepts token + per-line qty + lotIds + reversed stamp on a receipt entry', () => {
    const doc = new MaterialPO({
      orgId: 'o1', vendorId: '000000000000000000000001', poNumber: 'PO-1', kind: 'raw',
      lines: [{ materialId: '000000000000000000000002', qtyOrdered: 750 }],
      status: 'partially_received', createdBy: 'u1',
      receipts: [{ photoUrl: 'https://x/p.jpg', receiptToken: 'tok-1',
        lines: [{ index: 0, materialId: '000000000000000000000002', qty: 750, unitCost: 42 }],
        lotIds: ['000000000000000000000003'], reversedAt: new Date(), reversedBy: 'u2' }],
    })
    const err = doc.validateSync()
    expect(err).toBeUndefined()
    expect(doc.receipts[0].receiptToken).toBe('tok-1')
    expect(doc.receipts[0].lines[0].qty).toBe(750)
  })
  it('accepts receipt_reversal as a ledger reason', () => {
    const row = new RawMaterialLedger({ orgId: 'o1', rawMaterialId: '000000000000000000000002',
      lotId: 'GRN-1', delta: -750, reason: 'receipt_reversal', createdBy: 'u2' })
    expect(row.validateSync()).toBeUndefined()
  })
})
