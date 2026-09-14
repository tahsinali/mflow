import { Readable } from 'stream'
import ExcelJS from 'exceljs'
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
const DMG_HEADERS = new Set(['damaged', 'damaged qty', 'damage', 'damaged quantity'])
const REJ_HEADERS = new Set(['rejected', 'rejected qty', 'reject', 'rejected quantity'])
// Our (supplier) invoice number as the client records it. Never the GRN/ASN id — those aren't ours.
const INVOICE_HEADERS = new Set([
  'invoice no', 'invoice number', 'invoice_no', 'invoice_number', 'invoice', 'invoiceno',
  'vendor invoice no', 'vendor invoice number', 'vendor_invoice_no', 'vendor_invoice_number',
  'supplier invoice', 'supplier invoice no', 'supplier invoice number', 'supplier_invoice_no',
])

interface GrnCols { sku: number; qty: number; po?: number; batch?: number; damaged?: number; rejected?: number; invoice?: number }

// Locate the GRN columns in a worksheet's header row (row 1). Returns null when the required columns
// (SKU + received quantity) aren't both present — i.e. this isn't the GRN sheet. When both the exact
// Hyperpure header and a generic alias appear, the exact header wins.
function findGrnColumns(ws: ExcelJS.Worksheet): GrnCols | null {
  const col: Partial<GrnCols> = {}
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, c) => {
    const h = normHeader(cellText(cell.value))
    if (SKU_HEADERS.has(h) && (col.sku == null || h === 'item code')) col.sku = c
    if (QTY_HEADERS.has(h) && (col.qty == null || h === 'quantity - grn')) col.qty = c
    if (PO_HEADERS.has(h) && (col.po == null || h === 'po_number')) col.po = c
    if (BATCH_HEADERS.has(h) && col.batch == null) col.batch = c
    if (DMG_HEADERS.has(h) && col.damaged == null) col.damaged = c
    if (REJ_HEADERS.has(h) && col.rejected == null) col.rejected = c
    if (INVOICE_HEADERS.has(h) && col.invoice == null) col.invoice = c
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

  const lines: { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[] = []
  const poSet = new Set<string>()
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
    lines.push({
      clientSku: sku, receivedQty: qty,
      batchCode: col.batch ? (cellText(row.getCell(col.batch).value) || null) : null,
      damagedQty: col.damaged ? cellNum(row.getCell(col.damaged).value) : null,
      rejectedQty: col.rejected ? cellNum(row.getCell(col.rejected).value) : null,
    })
  }

  // Multi-PO guard: exactly one distinct po_number → use it; zero → null; MORE than one → null, so the
  // orchestrator sends it to a human rather than mis-filing every line under whichever PO appeared first.
  const poNumber = poSet.size === 1 ? [...poSet][0] : null
  // Every distinct invoice number cited — a GRN can receipt several dispatches of the PO.
  return normalizeParsedGrn({ poNumber, invoiceNos: [...invoiceSet.values()], client: { name: null, gstin: null }, lines })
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
