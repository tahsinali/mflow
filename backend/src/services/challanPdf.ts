import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import { sectionBar, kv, tableRow, D, N } from './pdfPrimitives'

// Seller (us) — from the org Company Profile. Same shape used by poPdf/invoicePdf.
export type DocCompany = {
  legalName?: string; gstin?: string; pan?: string
  billingAddress?: string; shippingAddress?: string
  contactPhone?: string; contactEmail?: string
  logo?: { data: string; contentType: string }
}
export type ChallanLine = {
  clientSku?: string; productLabel?: string; batchCode?: string; packSizeGrams?: number
  dispatchedUnits?: number; dispatchedCartons?: number; dispatchedWeightKg?: number
}
export type ChallanDocData = {
  company: DocCompany
  challan: {
    challanNo?: string; clientName?: string; clientGstin?: string; attn?: string; poNumbers?: string[]
    driverName?: string; driverPhone?: string; truckPlate?: string; insuranceNo?: string; receiverPhone?: string
    dispatchedAt?: string | Date; createdAt?: string | Date; lines: ChallanLine[]
  }
}

// Stream a quantity-only delivery challan that accompanies the goods (no prices).
export function streamChallanPdf(res: Response, d: ChallanDocData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${d.challan.challanNo ?? 'challan'}.pdf"`)
  doc.pipe(res)
  renderChallan(doc, d)
  doc.end()
}

// Stream several challans as ONE PDF, each starting on its own page. Used when a dispatch splits
// into one challan per PO — the user gets a single multi-page file instead of N downloads.
export function streamChallansPdf(res: Response, list: ChallanDocData[], filename = 'challans'): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`)
  doc.pipe(res)
  list.forEach((d, i) => { if (i > 0) doc.addPage(); renderChallan(doc, d) })
  doc.end()
}

// Draw one challan into an existing document at the current page. Does NOT create/pipe/end the doc,
// so it can be composed into a single- or multi-challan PDF.
function renderChallan(doc: PDFKit.PDFDocument, d: ChallanDocData): void {
  const L = doc.page.margins.left
  const R = doc.page.width - doc.page.margins.right
  const W = R - L
  const c = d.challan

  // ── Header: logo + seller name (left), title (right) ──
  const headTop = doc.y
  if (d.company.logo?.data) {
    try { doc.image(Buffer.from(d.company.logo.data, 'base64'), L, headTop, { fit: [120, 48] }) }
    catch { /* bad image — skip silently */ }
  }
  doc.fontSize(9).font('Helvetica-Bold').text(D(d.company.legalName), L, headTop + 52, { width: W / 2 })
  doc.fontSize(18).font('Helvetica-Bold').text('Delivery Challan', L, headTop + 8, { width: W, align: 'right' })
  doc.font('Helvetica').fontSize(8)
  doc.y = headTop + 78

  // ── Two-column: Consignee (left) | Dispatch Details (right) ──
  const colGap = 16
  const colW = (W - colGap) / 2
  const rightX = L + colW + colGap
  const blockTop = doc.y

  sectionBar(doc, 'Consignee', L, blockTop, colW)
  sectionBar(doc, 'Dispatch Details', rightX, blockTop, colW)
  let ly = blockTop + 16, ry = blockTop + 16
  ly = kv(doc, 'Name', D(c.clientName), L, ly, colW)
  ly = kv(doc, 'GSTIN', D(c.clientGstin), L, ly, colW)
  ly = kv(doc, 'ATTN', D(c.attn), L, ly, colW)
  ly = kv(doc, 'Receiver Phone', D(c.receiverPhone), L, ly, colW)
  const challanDate = c.dispatchedAt ?? c.createdAt
  ry = kv(doc, 'Challan No', D(c.challanNo), rightX, ry, colW)
  ry = kv(doc, 'PO No', D((c.poNumbers ?? []).join(', ')), rightX, ry, colW)
  ry = kv(doc, 'Date', D(challanDate ? new Date(challanDate).toLocaleDateString('en-IN') : ''), rightX, ry, colW)
  ry = kv(doc, 'Driver', D(c.driverName), rightX, ry, colW)
  ry = kv(doc, 'Driver Phone', D(c.driverPhone), rightX, ry, colW)
  ry = kv(doc, 'Truck', D(c.truckPlate), rightX, ry, colW)
  ry = kv(doc, 'Insurance No', D(c.insuranceNo), rightX, ry, colW)
  doc.y = Math.max(ly, ry) + 10

  // ── Line items table (quantity only) ──
  const cols: { label: string; w: number; align?: 'left' | 'right' }[] = [
    { label: 'Sr', w: 22 }, { label: 'Item Description', w: 0 }, { label: 'SKU', w: 70 },
    { label: 'Batch', w: 70 }, { label: 'Pack(g)', w: 48, align: 'right' },
    { label: 'Units', w: 48, align: 'right' }, { label: 'Cartons', w: 50, align: 'right' },
    { label: 'Weight(kg)', w: 60, align: 'right' },
  ]
  const fixed = cols.reduce((s, col) => s + col.w, 0)
  cols[1].w = W - fixed // Item Description takes the remainder

  doc.fontSize(7).font('Helvetica-Bold')
  tableRow(doc, cols, cols.map(col => col.label), L, doc.y, true)
  doc.font('Helvetica')
  let tUnits = 0, tCartons = 0, tWeight = 0
  c.lines.forEach((ln, i) => {
    if (doc.y > doc.page.height - 90) { doc.addPage(); tableRow(doc, cols, cols.map(col => col.label), L, doc.y, true) }
    tUnits += ln.dispatchedUnits ?? 0; tCartons += ln.dispatchedCartons ?? 0; tWeight += ln.dispatchedWeightKg ?? 0
    tableRow(doc, cols, [
      String(i + 1), D(ln.productLabel), D(ln.clientSku), D(ln.batchCode), N(ln.packSizeGrams),
      String(ln.dispatchedUnits ?? 0), String(ln.dispatchedCartons ?? 0), N(ln.dispatchedWeightKg),
    ], L, doc.y, false)
  })
  doc.font('Helvetica-Bold')
  tableRow(doc, cols, ['', 'Total', '', '', '', String(tUnits), String(tCartons), N(tWeight)], L, doc.y, false)
  doc.y += 12

  // ── Signature row ──
  const sigTop = doc.y
  const sigW = (W - 2 * colGap) / 3
  ;['Prepared By', 'Driver', 'Received By'].forEach((label, i) => {
    const x = L + i * (sigW + colGap)
    doc.moveTo(x, sigTop + 28).lineTo(x + sigW, sigTop + 28).strokeColor('#999').stroke()
    doc.fillColor('#000').fontSize(8).font('Helvetica').text(label, x, sigTop + 32, { width: sigW, align: 'center' })
  })
  doc.y = sigTop + 50
  doc.fontSize(7).fillColor('#555')
    .text('Note: This is an electronically generated delivery challan and accompanies the goods in transit.', L, doc.y, { width: W })
  doc.fillColor('#000')
}
