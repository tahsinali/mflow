import ExcelJS from 'exceljs'
import { normalizeParsedGrn, type ParsedGrn } from './grnParse'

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

// Header text → the ParsedGrn field it feeds. Exact (normalized) match; UPC is deliberately absent so
// clientSku is always the Item Code, never the barcode.
const ITEM_CODE = 'item code'
const PO_NUMBER = 'po_number'
const QTY_GRN = 'quantity - grn'

// Locate the GRN columns in a worksheet's header row (row 1). Returns null when the required columns
// (Item Code + Quantity - GRN) aren't both present — i.e. this isn't the GRN sheet.
function findGrnColumns(ws: ExcelJS.Worksheet): { sku: number; qty: number; po?: number } | null {
  const col: Record<string, number> = {}
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, c) => {
    const h = normHeader(cellText(cell.value))
    if (h === ITEM_CODE) col.sku = c
    else if (h === PO_NUMBER) col.po = c
    else if (h === QTY_GRN) col.qty = c
  })
  if (!col.sku || !col.qty) return null
  return { sku: col.sku, qty: col.qty, po: col.po }
}

export async function parseGrnXlsx(base64Xlsx: string): Promise<ParsedGrn> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(base64Xlsx, 'base64') as any)

  // Sheet scan: find the FIRST worksheet whose header row has the GRN columns (don't assume tab 0).
  let ws: ExcelJS.Worksheet | undefined
  let col: { sku: number; qty: number; po?: number } | undefined
  for (const sheet of wb.worksheets) {
    const found = findGrnColumns(sheet)
    if (found) { ws = sheet; col = found; break }
  }
  if (!ws || !col) return normalizeParsedGrn({ lines: [] })   // no GRN sheet → routes to review

  const lines: { clientSku: string; receivedQty: number }[] = []
  const poSet = new Set<string>()
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const sku = cellText(row.getCell(col.sku).value)
    const qty = cellNum(row.getCell(col.qty).value)
    if (col.po) { const p = cellText(row.getCell(col.po).value); if (p) poSet.add(p) }
    if (!sku || qty == null) continue        // blank / incomplete row → skip (mirrors PDF junk-line drop)
    lines.push({ clientSku: sku, receivedQty: qty })
  }

  // Multi-PO guard: exactly one distinct po_number → use it; zero → null; MORE than one → null, so the
  // orchestrator sends it to a human rather than mis-filing every line under whichever PO appeared first.
  const poNumber = poSet.size === 1 ? [...poSet][0] : null

  // Reuse the shared normalizer: it trims the PO, drops junk lines, and fills damaged/rejected nulls —
  // so xlsx and PDF land in byte-identical ParsedGrn shape. Client name/GSTIN aren't in the sheet.
  return normalizeParsedGrn({ poNumber, client: { name: null, gstin: null }, lines })
}
