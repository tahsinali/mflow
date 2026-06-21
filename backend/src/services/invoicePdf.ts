import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import { sectionBar, kv, tableRow, D, N } from './pdfPrimitives'
import { taxSplit } from './gst'
import { amountInWords } from './amountInWords'
import type { DocCompany } from './challanPdf'

export type InvoiceLine = {
  clientSku?: string; productLabel?: string; hsn?: string
  dispatchedUnits?: number; unitSellPrice?: number; gstRate?: number
}
export type InvoiceDocData = {
  company: DocCompany
  challan: {
    invoiceNo?: string; clientName?: string; clientGstin?: string
    gstMode?: 'intra' | 'inter'; dispatchedAt?: string | Date; lines: InvoiceLine[]
  }
}

const r2 = (n: number): number => Math.round(n * 100) / 100

// Stream a GST tax invoice (priced; CGST/SGST for intra-state, IGST for inter-state).
export function streamInvoicePdf(res: Response, d: InvoiceDocData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${d.challan.invoiceNo ?? 'invoice'}.pdf"`)
  doc.pipe(res)

  const L = doc.page.margins.left
  const R = doc.page.width - doc.page.margins.right
  const W = R - L
  const c = d.challan
  const mode: 'intra' | 'inter' = c.gstMode ?? 'inter'

  // ── Header ──
  const headTop = doc.y
  if (d.company.logo?.data) {
    try { doc.image(Buffer.from(d.company.logo.data, 'base64'), L, headTop, { fit: [120, 48] }) }
    catch { /* bad image — skip silently */ }
  }
  doc.fontSize(9).font('Helvetica-Bold').text(D(d.company.legalName), L, headTop + 52, { width: W / 2 })
  doc.fontSize(18).font('Helvetica-Bold').text('Tax Invoice', L, headTop + 8, { width: W, align: 'right' })
  doc.font('Helvetica').fontSize(8)
  doc.y = headTop + 78

  // ── Two-column: Bill To (left) | Invoice Details (right) ──
  const colGap = 16
  const colW = (W - colGap) / 2
  const rightX = L + colW + colGap
  const blockTop = doc.y
  sectionBar(doc, 'Bill To', L, blockTop, colW)
  sectionBar(doc, 'Invoice Details', rightX, blockTop, colW)
  let ly = blockTop + 16, ry = blockTop + 16
  ly = kv(doc, 'Name', D(c.clientName), L, ly, colW)
  ly = kv(doc, 'GSTIN', D(c.clientGstin), L, ly, colW)
  ry = kv(doc, 'Invoice No', D(c.invoiceNo), rightX, ry, colW)
  ry = kv(doc, 'Date', D(c.dispatchedAt ? new Date(c.dispatchedAt).toLocaleDateString('en-IN') : ''), rightX, ry, colW)
  ry = kv(doc, 'Seller GSTIN', D(d.company.gstin), rightX, ry, colW)
  ry = kv(doc, 'Seller PAN', D(d.company.pan), rightX, ry, colW)
  ry = kv(doc, 'Supply', mode === 'intra' ? 'Intra-state (CGST+SGST)' : 'Inter-state (IGST)', rightX, ry, colW)
  doc.y = Math.max(ly, ry) + 10

  // ── Line items table (columns adapt to GST mode) ──
  const taxCols: { label: string; w: number; align?: 'left' | 'right' }[] = mode === 'intra'
    ? [{ label: 'CGST', w: 52, align: 'right' }, { label: 'SGST', w: 52, align: 'right' }]
    : [{ label: 'IGST', w: 64, align: 'right' }]
  const cols: { label: string; w: number; align?: 'left' | 'right' }[] = [
    { label: 'Sr', w: 20 }, { label: 'Item Description', w: 0 }, { label: 'HSN', w: 40 },
    { label: 'Qty', w: 36, align: 'right' }, { label: 'Rate', w: 46, align: 'right' },
    { label: 'Taxable', w: 56, align: 'right' }, { label: 'GST%', w: 34, align: 'right' },
    ...taxCols, { label: 'Total', w: 60, align: 'right' },
  ]
  const fixed = cols.reduce((s, col) => s + col.w, 0)
  cols[1].w = W - fixed // Item Description takes the remainder

  doc.fontSize(7).font('Helvetica-Bold')
  tableRow(doc, cols, cols.map(col => col.label), L, doc.y, true)
  doc.font('Helvetica')
  let sumTaxable = 0, sumCgst = 0, sumSgst = 0, sumIgst = 0, grand = 0
  c.lines.forEach((ln, i) => {
    if (doc.y > doc.page.height - 120) { doc.addPage(); tableRow(doc, cols, cols.map(col => col.label), L, doc.y, true) }
    const units = ln.dispatchedUnits ?? 0
    const rate = ln.unitSellPrice ?? 0
    const gstRate = ln.gstRate ?? 0
    const taxable = r2(units * rate)
    const t = taxSplit(taxable, gstRate, mode)
    const total = r2(taxable + t.cgst + t.sgst + t.igst)
    sumTaxable += taxable; sumCgst += t.cgst; sumSgst += t.sgst; sumIgst += t.igst; grand += total
    const taxCells = mode === 'intra' ? [N(t.cgst), N(t.sgst)] : [N(t.igst)]
    tableRow(doc, cols, [
      String(i + 1), D(ln.productLabel), D(ln.hsn), String(units), N(rate), N(taxable), N(gstRate),
      ...taxCells, N(total),
    ], L, doc.y, false)
  })
  doc.font('Helvetica-Bold')
  const totalTaxCells = mode === 'intra' ? [N(r2(sumCgst)), N(r2(sumSgst))] : [N(r2(sumIgst))]
  tableRow(doc, cols, ['', 'Total', '', '', '', N(r2(sumTaxable)), '', ...totalTaxCells, N(r2(grand))], L, doc.y, false)
  doc.y += 10

  // ── Grand total + amount in words ──
  doc.fontSize(9).font('Helvetica-Bold').text(`Grand Total (INR): ${N(r2(grand))}`, L, doc.y, { width: W, align: 'right' })
  doc.font('Helvetica').fontSize(8).text(`Amount in Words: ${amountInWords(r2(grand))}`, L, doc.y + 2, { width: W })
  doc.moveDown(1)

  // ── Signature row ──
  const sigTop = doc.y
  const sigW = (W - 2 * colGap) / 3
  ;['Prepared By', 'Verified By', 'Authorised Signature'].forEach((label, i) => {
    const x = L + i * (sigW + colGap)
    doc.moveTo(x, sigTop + 28).lineTo(x + sigW, sigTop + 28).strokeColor('#999').stroke()
    doc.fillColor('#000').fontSize(8).font('Helvetica').text(label, x, sigTop + 32, { width: sigW, align: 'center' })
  })
  doc.y = sigTop + 50
  doc.fontSize(7).fillColor('#555')
    .text('Note: This is an electronically generated tax invoice hence does not require any physical signature.', L, doc.y, { width: W })
  doc.fillColor('#000')

  doc.end()
}
