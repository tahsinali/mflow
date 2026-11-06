import { test, expect } from 'vitest'
import { normalizeParsedGrn, normGrnDate, normMoney } from './services/grnParse'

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

test('normGrnDate: day-first, ISO, month names; rejects impossible dates', () => {
  expect(normGrnDate('05/09/2026')).toBe('2026-09-05')
  expect(normGrnDate('5-9-26')).toBe('2026-09-05')
  expect(normGrnDate('05.09.2026')).toBe('2026-09-05')
  expect(normGrnDate('2026-09-05')).toBe('2026-09-05')
  expect(normGrnDate('2026-09-05T00:00:00.000Z')).toBe('2026-09-05')   // an Excel date cell
  expect(normGrnDate('12-Sep-2026')).toBe('2026-09-12')
  expect(normGrnDate('12 September 2026')).toBe('2026-09-12')
  expect(normGrnDate('Sep 12, 2026')).toBe('2026-09-12')
  expect(normGrnDate('31/02/2026')).toBeNull()
  expect(normGrnDate('')).toBeNull()
  expect(normGrnDate(null)).toBeNull()
  expect(normMoney('₹1,234.50')).toBe(1234.5)
  expect(normMoney('5%')).toBe(5)
  expect(normMoney('n/a')).toBeNull()
})

test('normalizeParsedGrn: billing fields per line; header invoice applies to lines naming none; GST % from GST amount', () => {
  const out = normalizeParsedGrn({
    grnNumber: ' GRN-1 ', grnDate: '06/09/2026', invoiceNos: ['MS/1'], client: { gstin: 'X' },
    lines: [
      { clientSku: 'A', receivedQty: 4, invoiceDate: '05/09/2026', unitRate: '100', gstAmount: 20, lineAmount: '420.00' },
      { clientSku: 'B', receivedQty: 1, invoiceNo: 'MS/2', unitRate: 50, gstRate: 18 },
    ],
  })
  expect(out).toMatchObject({ grnNumber: 'GRN-1', grnDate: '2026-09-06', invoiceNos: ['MS/1', 'MS/2'] })
  expect(out.lines[0]).toMatchObject({ invoiceNo: 'MS/1', invoiceDate: '2026-09-05', unitRate: 100, gstRate: 5, lineAmount: 420 })
  expect(out.lines[1]).toMatchObject({ invoiceNo: 'MS/2', unitRate: 50, gstRate: 18 })
  expect(out.lines[1].invoiceDate).toBeUndefined()
})

test('normalizeParsedGrn: a printed 0.00 line total is kept as 0 (a fully rejected line), not dropped as missing', () => {
  const out = normalizeParsedGrn({ lines: [{ clientSku: 'SKU253723405', receivedQty: 0, rejectedQty: 17, unitRate: 62, lineAmount: '0.00' }] })
  expect(out.lines[0]).toMatchObject({ receivedQty: 0, rejectedQty: 17, unitRate: 62, lineAmount: 0 })
})
