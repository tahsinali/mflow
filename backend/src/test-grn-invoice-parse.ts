import { test, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { invoiceNoKeys, normalizeParsedGrn, normInvoiceNo } from './services/grnParse'
import { parseGrnXlsx } from './services/grnParseXlsx'
import { suggestChannel } from './backfill-client-channel'

async function xlsx(headers: string[], rows: any[][]): Promise<string> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('GRN')
  ws.addRow(headers)
  for (const r of rows) ws.addRow(r)
  return Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer).toString('base64')
}

test('normInvoiceNo: separators, case and spaces are not significant', () => {
  expect(normInvoiceNo('MS/0412')).toBe('MS0412')
  expect(normInvoiceNo('ms-0412')).toBe('MS0412')
  expect(normInvoiceNo(' ms 0412 ')).toBe('MS0412')
  expect(normInvoiceNo(null)).toBe('')
})

test('normInvoiceNo: a letter O in the trailing number reads as zero (GRN reader misread), not elsewhere', () => {
  expect(normInvoiceNo('MSO620')).toBe('MS0620')
  expect(normInvoiceNo('MS0620')).toBe('MS0620')
  expect(normInvoiceNo('SO')).toBe('SO')
})

test('invoiceNoKeys: a batch typed into one field answers to each number', () => {
  expect([...invoiceNoKeys('ms0619 ms0620 ms0621')]).toEqual(expect.arrayContaining(['MS0619', 'MS0620', 'MS0621']))
  expect(invoiceNoKeys('Ms0652. MS0653.  MS0656').has('MS0653')).toBe(true)
  expect(invoiceNoKeys('MS 0412').has('MS0412')).toBe(true)
  expect(invoiceNoKeys('MS 0412').has('MS')).toBe(false)
  expect(invoiceNoKeys('MS/0412').has('MS0412')).toBe(true)
})

test('normalizeParsedGrn: keeps printed invoice numbers, drops blanks and normalised duplicates', () => {
  expect(normalizeParsedGrn({ invoiceNos: [' MS/0412 ', 'ms-0412', 'MS/0413', ' / '], lines: [] }).invoiceNos).toEqual(['MS/0412', 'MS/0413'])
  expect(normalizeParsedGrn({ invoiceNo: 412, lines: [] }).invoiceNos).toEqual(['412'])   // lone value tolerated
  expect(normalizeParsedGrn({ lines: [] }).invoiceNos).toEqual([])
})

test('parseGrnXlsx: reads the invoice number from an invoice column', async () => {
  const b64 = await xlsx(['Item Code', 'po_number', 'Vendor Invoice No', 'Quantity - GRN'], [
    ['S1', 'PO1', 'MS/0412', 10],
    ['S2', 'PO1', 'MS/0412', 4],
  ])
  const p = await parseGrnXlsx(b64)
  expect(p.invoiceNos).toEqual(['MS/0412'])
  expect(p.lines).toHaveLength(2)
})

test('parseGrnXlsx: a sheet citing several invoices yields all of them', async () => {
  const b64 = await xlsx(['Item Code', 'po_number', 'Invoice Number', 'Quantity - GRN'], [
    ['S1', 'PO1', 'MS/0412', 10],
    ['S2', 'PO1', 'MS/0413', 4],
  ])
  expect((await parseGrnXlsx(b64)).invoiceNos).toEqual(['MS/0412', 'MS/0413'])
})

test('suggestChannel: brand from legal name', () => {
  expect(suggestChannel('Firstclub Technology PVT. LTD')).toBe('firstclub')
  expect(suggestChannel('MOKSH ENTERPRISES')).toBe('noice')
  expect(suggestChannel('Zomato Hyperpure Private Limited')).toBe('blinkit')
  expect(suggestChannel('Acme Traders')).toBeNull()
})
