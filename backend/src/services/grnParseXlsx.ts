import { Readable } from 'stream'
import ExcelJS from 'exceljs'
import { createHash } from 'crypto'
import { normalizeParsedGrn, normInvoiceNo, type ParsedGrn } from './grnParse'

// One client sends its GRN as an Excel "Combined GRN" sheet instead of a PDF. We parse it by MAPPED
// COLUMNS (no LLM) and hand the result through the SAME `normalizeParsedGrn` → `resolveGrnToPo` →
// `commitGrn` path the PDF flow uses. Columns are located by header TEXT (row 1), not letters, so a
// reordered export still works; an unrecognized sheet yields zero lines and routes to human review.
//
// Two robustness guards, because file names / tab names / client layouts vary:
//   - Sheet scan: we don't assume the GRN is the FIRST tab — we scan every worksheet for the one whose
//     header row carries the required columns, so a cover/summary tab in front doesn't derail us.
//   - Multi-PO guard: the export is a "Consolidated" report. If a single sheet ever spans more than one
//     distinct po_number, we do NOT pick one and file everything under it (that would mis-attribute the
//     other PO's lines). We null the PO so the orchestrator routes it to a human instead of auto-filing.

// Collapse an exceljs cell into a trimmed string. Cells can be a raw scalar, a formula result
// (`{ formula, result }`), rich text (`{ richText: [...] }`), or a hyperlink (`{ text, hyperlink }`).
function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return ''
  if (typeof v === 'object') {
    const o = v as any
    if (Array.isArray(o.richText)) return o.richText.map((r: any) => r?.text ?? '').join('').trim()
    if ('result' in o) return cellText(o.result)
    if ('text' in o) return String(o.text).trim()
    if (o instanceof Date) return o.toISOString()
    return ''
  }
  return String(v).trim()
}

function cellNum(v: ExcelJS.CellValue): number | null {
  const s = cellText(v).replace(/,/g, '')
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

// Normalize a header for matching: lower-case, collapse internal whitespace, trim.
const normHeader = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

// Header text → the ParsedGrn field it feeds. Matching is EXACT on the normalized header (never a
// substring — so "quantity - po" can't be mistaken for the received "quantity - grn"). The Hyperpure
// xlsx headers come first; the extra aliases let an operator-authored CSV use plainer column names.
const SKU_HEADERS = new Set(['item code', 'sku', 'client sku', 'clientsku', 'item', 'item_code'])
const QTY_HEADERS = new Set(['quantity - grn', 'quantity', 'qty', 'received', 'received qty', 'receivedqty', 'grn qty'])
const PO_HEADERS = new Set(['po_number', 'po number', 'po', 'ponumber', 'po no', 'po_no'])
const BATCH_HEADERS = new Set(['batch', 'batch code', 'batchcode', 'lot', 'lot number', 'batch no'])
// An Accepted column beats Received: rejected units are not paid for, and the GRN's received column counts them.
const ACCEPTED_HEADERS = new Set(['accepted', 'accepted qty', 'accepted quantity', 'accepted_qty', 'qty accepted'])
const DMG_HEADERS = new Set(['damaged', 'damaged qty', 'damage', 'damaged quantity'])
const REJ_HEADERS = new Set(['rejected', 'rejected qty', 'reject', 'rejected quantity'])
// Our (supplier) invoice number as the client records it. Never the GRN/ASN id — those aren't ours.
const INVOICE_HEADERS = new Set([
  'invoice no', 'invoice number', 'invoice_no', 'invoice_number', 'invoice', 'invoiceno',
  'vendor invoice no', 'vendor invoice number', 'vendor_invoice_no', 'vendor_invoice_number',
  'supplier invoice', 'supplier invoice no', 'supplier invoice number', 'supplier_invoice_no',
])

// Billing columns (spec 2026-10-08): the GRN is the billing source of truth, so its own rate/GST/dates are read
// when the sheet carries them. Absent columns leave the fields unset (the line is then unpriced, never guessed).
const RATE_HEADERS = new Set(['unit rate', 'rate', 'unit price', 'price', 'basic rate', 'unit_price', 'unit_rate', 'landing rate', 'cost price', 'unit cost'])
const GST_HEADERS = new Set(['gst', 'gst %', 'gst%', 'gst rate', 'gst_rate', 'tax %', 'tax rate', 'tax_rate', 'igst %', 'igst rate'])
const AMOUNT_HEADERS = new Set(['total grn amount', 'amount', 'total', 'total amount', 'line total', 'total value', 'value', 'amount incl gst', 'total_amount', 'grn value', 'grn amount'])
// Hyperpure prints a GST-INCLUSIVE "Landing Rate - GRN" plus the per-unit "Tax Amount" inside it (72 = 68.57 + 3.43
// at 5%), so the ex-GST rate and GST % are derived from the pair.
const INCL_RATE_HEADERS = new Set(['landing rate - grn'])
const UNIT_TAX_HEADERS = new Set(['tax amount'])
const INVOICE_DATE_HEADERS = new Set(['invoice date', 'invoice_date', 'vendor invoice date', 'supplier invoice date', 'inv date'])
const GRN_NO_HEADERS = new Set(['grn number', 'grn no', 'grn_number', 'grn_no', 'grn id', 'grn_id', 'grn'])
const GRN_DATE_HEADERS = new Set(['grn date', 'grn_date', 'received date', 'receipt date', 'grn created at', 'received_date'])
const GSTIN_HEADERS = new Set(['gstin', 'buyer gstin', 'client gstin', 'customer gstin', 'gstin no', 'buyer_gstin'])

interface GrnCols {
  sku: number; qty: number; accepted?: number; po?: number; batch?: number; damaged?: number; rejected?: number; invoice?: number
  rate?: number; gst?: number; amount?: number; inclRate?: number; unitTax?: number; invoiceDate?: number; grnNo?: number; grnDate?: number; gstin?: number
}

// Locate the GRN columns in a worksheet's header row (row 1). Returns null when the required columns
// (SKU + received quantity) aren't both present — i.e. this isn't the GRN sheet. When both the exact
// Hyperpure header and a generic alias appear, the exact header wins.
function findGrnColumns(ws: ExcelJS.Worksheet): GrnCols | null {
  const col: Partial<GrnCols> = {}
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, c) => {
    const h = normHeader(cellText(cell.value))
    if (SKU_HEADERS.has(h) && (col.sku == null || h === 'item code')) col.sku = c
    if (QTY_HEADERS.has(h) && (col.qty == null || h === 'quantity - grn') && col.accepted == null) col.qty = c
    if (ACCEPTED_HEADERS.has(h) && col.accepted == null) { col.accepted = c; col.qty = c }
    if (PO_HEADERS.has(h) && (col.po == null || h === 'po_number')) col.po = c
    if (BATCH_HEADERS.has(h) && col.batch == null) col.batch = c
    if (DMG_HEADERS.has(h) && col.damaged == null) col.damaged = c
    if (REJ_HEADERS.has(h) && col.rejected == null) col.rejected = c
    if (INVOICE_HEADERS.has(h) && col.invoice == null) col.invoice = c
    if (RATE_HEADERS.has(h) && col.rate == null) col.rate = c
    if (GST_HEADERS.has(h) && col.gst == null) col.gst = c
    if (AMOUNT_HEADERS.has(h) && (col.amount == null || h === 'total grn amount')) col.amount = c
    if (INCL_RATE_HEADERS.has(h) && col.inclRate == null) col.inclRate = c
    if (UNIT_TAX_HEADERS.has(h) && col.unitTax == null) col.unitTax = c
    if (INVOICE_DATE_HEADERS.has(h) && col.invoiceDate == null) col.invoiceDate = c
    if (GRN_NO_HEADERS.has(h) && col.grnNo == null) col.grnNo = c
    if (GRN_DATE_HEADERS.has(h) && col.grnDate == null) col.grnDate = c
    if (GSTIN_HEADERS.has(h) && col.gstin == null) col.gstin = c
  })
  if (col.sku == null || col.qty == null) return null
  return col as GrnCols
}

// Shared extraction for BOTH the xlsx and csv feeds: scan the workbook's sheets for the GRN columns,
// pull one line per data row, and apply the multi-PO guard. Both formats land in a byte-identical
// ParsedGrn via normalizeParsedGrn (which trims the PO, drops junk lines, fills damaged/rejected nulls).
function parseGrnFromWorkbook(wb: ExcelJS.Workbook): ParsedGrn {
  // Sheet scan: find the FIRST worksheet whose header row has the GRN columns (don't assume tab 0).
  let ws: ExcelJS.Worksheet | undefined
  let col: GrnCols | undefined
  for (const sheet of wb.worksheets) {
    const found = findGrnColumns(sheet)
    if (found) { ws = sheet; col = found; break }
  }
  if (!ws || !col) return normalizeParsedGrn({ lines: [] })   // no GRN sheet → routes to review

  const lines: Record<string, unknown>[] = []
  const poSet = new Set<string>()
  const grnNos = new Set<string>(), grnDates = new Set<string>(), gstins = new Set<string>()
  const text = (r: ExcelJS.Row, c: number | undefined) => c ? cellText(r.getCell(c).value) : ''
  const invoiceSet = new Map<string, string>()   // normalised → first printed form
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const sku = cellText(row.getCell(col.sku).value)
    const qty = cellNum(row.getCell(col.qty).value)
    if (col.po) { const p = cellText(row.getCell(col.po).value); if (p) poSet.add(p) }
    if (col.invoice) {
      const inv = cellText(row.getCell(col.invoice).value)
      if (normInvoiceNo(inv) && !invoiceSet.has(normInvoiceNo(inv))) invoiceSet.set(normInvoiceNo(inv), inv)
    }
    if (!sku || qty == null) continue        // blank / incomplete row → skip (mirrors PDF junk-line drop)
    if (text(row, col.grnNo)) grnNos.add(text(row, col.grnNo))
    if (text(row, col.grnDate)) grnDates.add(text(row, col.grnDate))
    if (text(row, col.gstin)) gstins.add(text(row, col.gstin).toUpperCase())
    const line: Record<string, unknown> = {
      clientSku: sku, receivedQty: qty,
      batchCode: col.batch ? (cellText(row.getCell(col.batch).value) || null) : null,
      damagedQty: col.damaged ? cellNum(row.getCell(col.damaged).value) : null,
      rejectedQty: col.rejected ? cellNum(row.getCell(col.rejected).value) : null,
    }
    // Billing fields go through normalizeParsedGrn's own cleaning (dates day-first, ₹/%/commas stripped).
    if (col.invoice && text(row, col.invoice)) line.invoiceNo = text(row, col.invoice)
    if (col.invoiceDate) line.invoiceDate = text(row, col.invoiceDate)
    if (col.rate) line.unitRate = text(row, col.rate)
    if (col.gst) line.gstRate = text(row, col.gst)
    if (col.amount) line.lineAmount = text(row, col.amount)
    if (col.rate == null && col.inclRate && col.unitTax) {
      const incl = cellNum(row.getCell(col.inclRate).value), tax = cellNum(row.getCell(col.unitTax).value)
      if (incl != null && tax != null && incl > tax && tax >= 0) {
        line.unitRate = Math.round((incl - tax) * 10000) / 10000
        line.gstRate = Math.round(tax / (incl - tax) * 100 * 100) / 100
      }
    }
    lines.push(line)
  }

  // Multi-PO guard: exactly one distinct po_number → use it; zero → null; MORE than one → null, so the
  // orchestrator sends it to a human rather than mis-filing every line under whichever PO appeared first.
  const poNumber = poSet.size === 1 ? [...poSet][0] : null
  // Every distinct invoice number cited — a GRN can receipt several dispatches of the PO.
  // GRN number/date/GSTIN are document-level; a sheet that mixes several of one is a consolidated export, so the
  // field is left null rather than picking one (GSTIN null ⇒ the caller falls back to the matched PO's client).
  const one = (s: Set<string>) => s.size === 1 ? [...s][0] : null
  return normalizeParsedGrn({
    poNumber, invoiceNos: [...invoiceSet.values()], client: { name: null, gstin: one(gstins) }, lines,
    grnNumber: one(grnNos), grnDate: one(grnDates),
  })
}

// A consolidated report can cover several POs (Hyperpure's "Combined GRN"). The single-GRN parse above refuses to
// pick one; this splits the sheet by its po_number column into one ParsedGrn per PO, each parsed exactly like a
// one-PO sheet. A sheet with no po column, or a single PO, gives one ParsedGrn — identical to parseGrnXlsx.
// The file key for one PO's part of a multi-PO GRN report — the email path and a manual upload of the same Excel
// derive the same key, so a part filed from email is recognised (not duplicated) when someone uploads the file.
export const partFileHash = (wholeFileHash: string, poNumber: string | null | undefined) =>
  createHash('sha256').update(`${wholeFileHash}:${poNumber ?? ''}`).digest('hex')

export async function parseGrnXlsxPerPo(base64Xlsx: string): Promise<ParsedGrn[]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(base64Xlsx, 'base64') as any)
  let ws: ExcelJS.Worksheet | undefined, col: GrnCols | undefined
  for (const sheet of wb.worksheets) { const found = findGrnColumns(sheet); if (found) { ws = sheet; col = found; break } }
  if (!ws || !col?.po) return [parseGrnFromWorkbook(wb)]
  const rowsByPo = new Map<string, number[]>()
  for (let r = 2; r <= ws.rowCount; r++) {
    const p = cellText(ws.getRow(r).getCell(col.po).value)
    if (p) rowsByPo.set(p, [...(rowsByPo.get(p) ?? []), r])
  }
  if (rowsByPo.size <= 1) return [parseGrnFromWorkbook(wb)]
  // One single-sheet workbook per PO (header row + that PO's rows), through the same extraction.
  const out: ParsedGrn[] = []
  for (const rows of rowsByPo.values()) {
    const one = new ExcelJS.Workbook()
    const sh = one.addWorksheet('GRN')
    sh.addRow(ws.getRow(1).values as any[])
    for (const r of rows) sh.addRow(ws.getRow(r).values as any[])
    out.push(parseGrnFromWorkbook(one))
  }
  return out
}

export async function parseGrnXlsx(base64Xlsx: string): Promise<ParsedGrn> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(base64Xlsx, 'base64') as any)
  return parseGrnFromWorkbook(wb)
}

// CSV feed for the manual upload page. ExcelJS reads the CSV into a worksheet, so it reuses the exact
// same column-mapping + multi-PO logic as the xlsx path — one code path, two file types.
export async function parseGrnCsv(base64Csv: string): Promise<ParsedGrn> {
  const wb = new ExcelJS.Workbook()
  await wb.csv.read(Readable.from(Buffer.from(base64Csv, 'base64')))
  return parseGrnFromWorkbook(wb)
}
