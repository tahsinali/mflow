import { test, expect } from 'vitest'
import { normalizeParsedGrn } from './services/grnParse'

test('normalizeParsedGrn: keeps client, trims PO, drops junk lines', () => {
  const out = normalizeParsedGrn({
    poNumber: '  BLRPO126101 ',
    client: { name: ' NOICE ', gstin: '29AAPCM0407K1Z7' },
    lines: [
      { clientSku: 'SKU1', batchCode: 'B1', receivedQty: 10 },
      { clientSku: '', receivedQty: 5 },            // no SKU → dropped
      { clientSku: 'SKU2', receivedQty: 'x' },       // non-finite qty → dropped
    ],
  })
  expect(out.poNumber).toBe('BLRPO126101')
  expect(out.client).toEqual({ name: 'NOICE', gstin: '29AAPCM0407K1Z7' })
  expect(out.lines).toEqual([{ clientSku: 'SKU1', batchCode: 'B1', receivedQty: 10, damagedQty: null, rejectedQty: null }])
})

test('normalizeParsedGrn: absent client → nulls, absent PO → null', () => {
  const out = normalizeParsedGrn({ lines: [] })
  expect(out.poNumber).toBeNull()
  expect(out.client).toEqual({ name: null, gstin: null })
})
