import { test, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { parseGrnXlsx, parseGrnCsv } from './services/grnParseXlsx'

// Build a workbook in memory matching this client's real "Combined GRN" sheet, return it as base64
// (the same shape the inbound fetch hands the parser). `headers`/`rows` are overridable per test so we
// can exercise reordering, whitespace, and blank rows without shipping a binary fixture.
async function xlsxBase64(opts: {
  sheet?: string
  headers?: string[]
  rows?: any[][]
  coverSheet?: { name: string; rows: any[][] }   // an unrelated tab placed BEFORE the GRN tab
} = {}): Promise<string> {
  const headers = opts.headers ?? [
    'Item Code', 'po_number', 'Product UPC', 'Product Description',
    'MRP', 'Tax Amount', 'Landing Rate - PO', 'Landing Rate - GRN',
    'Quantity - PO', 'Quantity - GRN', 'Fill rate (%)', 'Total GRN Amount', 'GMV Loss',
  ]
  const rows = opts.rows ?? [
    [10223805, '41693910005202', '8908026610116', 'Whole Wheat Sharbati Atta (1 KG)', 96, 3.43, 72, 72, 15, 15, 100, 1080, 0],
    [10223391, '41693910005202', '8908026610048', 'Multigrain Atta 62% Wheat (1 KG)', 119, 4.25, 89.25, 89.25, 13, 13, 100, 1160.25, 0],
  ]
  const wb = new ExcelJS.Workbook()
  if (opts.coverSheet) {
    const cover = wb.addWorksheet(opts.coverSheet.name)
    opts.coverSheet.rows.forEach(r => cover.addRow(r))
  }
  const ws = wb.addWorksheet(opts.sheet ?? 'Combined GRN')
  ws.addRow(headers)
  rows.forEach(r => ws.addRow(r))
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf).toString('base64')
}

test('parseGrnXlsx: maps Item Code / po_number / Quantity-GRN into ParsedGrn lines', async () => {
  const out = await parseGrnXlsx(await xlsxBase64())
  expect(out.poNumber).toBe('41693910005202')
  expect(out.client).toEqual({ name: null, gstin: null })   // not in the sheet
  expect(out.lines).toEqual([
    // Billing fields: ex-GST rate + GST % derived from the GST-inclusive landing rate and its per-unit tax; the
    // printed "Total GRN Amount" is the line value.
    { clientSku: '10223805', batchCode: null, receivedQty: 15, damagedQty: null, rejectedQty: null, unitRate: 68.57, gstRate: 5, lineAmount: 1080 },
    { clientSku: '10223391', batchCode: null, receivedQty: 13, damagedQty: null, rejectedQty: null, unitRate: 85, gstRate: 5, lineAmount: 1160.25 },
  ])
})

test('parseGrnXlsx: plain billing columns (rate, GST %, invoice no/date, GRN no/date, GSTIN) are read day-first', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    headers: ['SKU', 'Qty', 'PO Number', 'Invoice No', 'Invoice Date', 'Rate', 'GST %', 'Amount', 'GRN No', 'GRN Date', 'GSTIN'],
    rows: [
      ['A1', 4, 'PO9', 'MS/0412', '05/09/2026', '₹100.00', '5%', '420', 'G-77', '06/09/2026', '29aapcm0407k1z7'],
      ['A2', 1, 'PO9', 'MS/0413', '07/09/2026', 50, 18, 59, 'G-77', '06/09/2026', '29AAPCM0407K1Z7'],
    ],
  }))
  expect(out).toMatchObject({ poNumber: 'PO9', grnNumber: 'G-77', grnDate: '2026-09-06', client: { gstin: '29AAPCM0407K1Z7' }, invoiceNos: ['MS/0412', 'MS/0413'] })
  expect(out.lines.map(l => [l.invoiceNo, l.invoiceDate, l.unitRate, l.gstRate, l.lineAmount])).toEqual([
    ['MS/0412', '2026-09-05', 100, 5, 420],
    ['MS/0413', '2026-09-07', 50, 18, 59],
  ])
})

test('parseGrnXlsx: clientSku preserved as the exact Item Code string (numeric cell, no trim/case change)', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    rows: [[10223805, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 5, 5, 100, 0, 0]],
  }))
  expect(out.lines[0].clientSku).toBe('10223805')   // NOT the UPC 8908026610116
})

test('parseGrnXlsx: receivedQty comes from Quantity - GRN, not Quantity - PO', async () => {
  // A short receipt: ordered 15, received 12. receivedQty must be 12.
  const out = await parseGrnXlsx(await xlsxBase64({
    rows: [[10223805, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 15, 12, 80, 0, 0]],
  }))
  expect(out.lines[0].receivedQty).toBe(12)
})

test('parseGrnXlsx: is header-name driven — tolerates reordered columns and header whitespace', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    headers: [' Quantity - GRN ', 'Product Description', 'po_number ', ' Item Code'],
    rows: [[7, 'desc', '41693910005202', 'SKU-9']],
  }))
  expect(out.poNumber).toBe('41693910005202')
  expect(out.lines).toEqual([{ clientSku: 'SKU-9', batchCode: null, receivedQty: 7, damagedQty: null, rejectedQty: null }])
})

test('parseGrnXlsx: skips blank rows and rows missing a SKU or quantity', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    rows: [
      [10223805, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 15, 15, 100, 0, 0],
      [null, null, null, null, null, null, null, null, null, null, null, null, null],  // blank
      [null, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 15, 15, 100, 0, 0],           // no SKU
      [10229999, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 15, null, 100, 0, 0],     // no GRN qty
    ],
  }))
  expect(out.lines).toEqual([
    { clientSku: '10223805', batchCode: null, receivedQty: 15, damagedQty: null, rejectedQty: null, lineAmount: 0 },   // the filler 0 in Total GRN Amount is a printed total
  ])
})

test('parseGrnXlsx: unrecognized sheet (required headers absent) → no lines, safe for review routing', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    headers: ['Foo', 'Bar', 'Baz'],
    rows: [['a', 'b', 'c']],
  }))
  expect(out.poNumber).toBeNull()
  expect(out.lines).toEqual([])
})

test('parseGrnXlsx: sheet scan — finds the GRN tab even behind a leading cover/summary tab', async () => {
  const out = await parseGrnXlsx(await xlsxBase64({
    coverSheet: { name: 'Summary', rows: [['Report generated'], ['Vendor: Mill Story'], ['Date', '2026-07-31']] },
    rows: [[10223805, '41693910005202', 'upc', 'desc', 0, 0, 0, 0, 15, 15, 100, 0, 0]],
  }))
  expect(out.poNumber).toBe('41693910005202')
  expect(out.lines).toEqual([{ clientSku: '10223805', batchCode: null, receivedQty: 15, damagedQty: null, rejectedQty: null, lineAmount: 0 }])
})

test('parseGrnXlsx: multi-PO guard — a sheet spanning >1 po_number nulls the PO (routes to review), keeps lines', async () => {
  // A "Consolidated" sheet with two different POs must NOT be filed under whichever appears first.
  const out = await parseGrnXlsx(await xlsxBase64({
    rows: [
      [10223805, '41693910005202', 'upc', 'd', 0, 0, 0, 0, 15, 15, 100, 0, 0],
      [10223391, '36025110000733', 'upc', 'd', 0, 0, 0, 0, 13, 13, 100, 0, 0],   // different PO
    ],
  }))
  expect(out.poNumber).toBeNull()          // ambiguous PO → orchestrator sends to a human, never auto-files
  expect(out.lines).toHaveLength(2)        // lines preserved so the review email can show them
})

test('parseGrnXlsx: single PO repeated across many rows still resolves (not tripped by the multi-PO guard)', async () => {
  const out = await parseGrnXlsx(await xlsxBase64())   // default: 2 rows, same PO
  expect(out.poNumber).toBe('41693910005202')
  expect(out.lines).toHaveLength(2)
})

const csvB64 = (s: string) => Buffer.from(s).toString('base64')

test('parseGrnCsv: generic headers (SKU/PO/Quantity + batch/damaged/rejected) → ParsedGrn lines', async () => {
  const out = await parseGrnCsv(csvB64(
    'SKU,PO,Quantity,Batch,Damaged,Rejected\n' +
    'S1,PO-9,10,B1,1,0\n' +
    'S2,PO-9,5,,,\n',
  ))
  expect(out.poNumber).toBe('PO-9')
  expect(out.lines).toEqual([
    { clientSku: 'S1', batchCode: 'B1', receivedQty: 10, damagedQty: 1, rejectedQty: 0 },
    { clientSku: 'S2', batchCode: null, receivedQty: 5, damagedQty: null, rejectedQty: null },
  ])
})

test('parseGrnCsv: Hyperpure-style headers work; multi-PO nulls the PO for human review', async () => {
  const out = await parseGrnCsv(csvB64(
    'Item Code,po_number,Quantity - GRN\n' +
    'S1,PO-A,3\n' +
    'S2,PO-B,4\n',
  ))
  expect(out.poNumber).toBeNull()   // two distinct POs → guard nulls it
  expect(out.lines.map(l => [l.clientSku, l.receivedQty])).toEqual([['S1', 3], ['S2', 4]])
})

test('parseGrnCsv: an unrecognized sheet (no SKU/qty columns) yields zero lines → review', async () => {
  const out = await parseGrnCsv(csvB64('Foo,Bar\n1,2\n'))
  expect(out.lines).toEqual([])
})

test('parseGrnXlsx: an Accepted column beats Received, whichever comes first', async () => {
  for (const headers of [['SKU', 'Received Qty', 'Accepted Qty', 'Rejected Qty'], ['SKU', 'Accepted Qty', 'Received Qty', 'Rejected Qty']]) {
    const acc = headers.indexOf('Accepted Qty'), rec = headers.indexOf('Received Qty')
    const row: any[] = ['SKU254028302', null, null, 10]; row[acc] = 190; row[rec] = 200
    const out = await parseGrnXlsx(await xlsxBase64({ headers, rows: [row] }))
    expect(out.lines[0]).toMatchObject({ clientSku: 'SKU254028302', receivedQty: 190, rejectedQty: 10 })
  }
})
