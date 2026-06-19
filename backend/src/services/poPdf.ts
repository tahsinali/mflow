import PDFDocument from 'pdfkit'
import type { Response } from 'express'

// Buyer (us) — from the org Company Profile. Renders the letterhead + billing/shipping blocks.
export type PoPdfCompany = {
  legalName?: string; gstin?: string; pan?: string
  billingAddress?: string; shippingAddress?: string
  contactPhone?: string; contactEmail?: string
  logo?: { data: string; contentType: string }   // base64
}
// Vendor (supplier we're buying from). Fields beyond name/address/gstin are placeholdered today.
export type PoPdfVendor = {
  name: string; address?: string; postalCode?: string; gstin?: string; pan?: string
  contactPerson?: string; contactEmail?: string; contactPhone?: string
}
export type PoPdfMeta = {
  poNumber: string; poDate?: string; releaseDate?: string; paymentTerms?: string
  expectedDeliveryDate?: string; expiryDate?: string; status?: string
}
// Line columns mirror the reference PO; priced/tax fields are placeholders until the price catalogue.
export type PoPdfLine = {
  name: string; sku?: string; hsn?: string; coo?: string; qty: number
  mrp?: number; unitCost?: number; taxable?: number
  cgst?: number; sgst?: number; igst?: number; cess?: number; total?: number
}
export type PoPdfData = {
  company: PoPdfCompany; vendor: PoPdfVendor; meta: PoPdfMeta; lines: PoPdfLine[]
}

// Terms & conditions — verbatim from the reference procurement PO.
const TERMS = [
  'Vendor shall comply with all applicable central, state, and local laws, Government orders, and regulations in fulfilling this Purchase Order (PO).',
  'Kindly note that the products are subject to verification at our end. We shall get back to you in case of any issues regarding quality, defects, or deficiencies.',
  'Vendor shall supply the products in compliance with any specifications and schedule as set forth in the PO. Time is of the essence.',
  'Vendor shall bear the risk of loss of products (including damage, shortages, etc.) until their receipt and acceptance by us.',
  'This PO shall be valid until the delivery date mentioned in the PO. If the delivery date is not mentioned, the PO shall be valid for a maximum period of 30 days from the date of the PO unless otherwise extended by us in writing. Post expiry of the PO, the terms of the same shall not be binding on us.',
  'Payments will be made by us only if the Vendor issues a valid tax invoice in accordance with applicable laws.',
  'The invoice issued by the Vendor shall mandatorily incorporate the PO No., wherever applicable.',
  'The Invoiced Unit Cost must not exceed the PO Unit Cost. Any invoice reflecting a higher unit price will be rejected or held for correction. Any price adjustments must be finalized via a Revised PO before the invoice is generated.',
  'Vendor is responsible for ensuring HSN/SAC codes and GST rates match the PO exactly. Any increase in the final Unit Cost resulting from incorrect tax application is the sole liability of the vendor if not corrected via a Revised PO before sending the invoice.',
  'Price escalations, freight surcharges, or additional fees not itemized within the Unit Cost of the PO will not be honored or paid.',
]

const PH = '—'
const D = (v: unknown): string => (v === undefined || v === null || v === '') ? PH : String(v)
const N = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v)) ? v.toFixed(2) : PH

// Stream a one+-page procurement PO PDF in the reference layout.
export function streamPoPdf(res: Response, d: PoPdfData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${d.meta.poNumber}.pdf"`)
  doc.pipe(res)

  const L = doc.page.margins.left
  const R = doc.page.width - doc.page.margins.right
  const W = R - L

  // ── Header: logo + buyer name (left), title (right) ──
  const headTop = doc.y
  if (d.company.logo?.data) {
    try { doc.image(Buffer.from(d.company.logo.data, 'base64'), L, headTop, { fit: [120, 48] }) }
    catch { /* bad image — skip silently */ }
  }
  doc.fontSize(9).font('Helvetica-Bold').text(D(d.company.legalName), L, headTop + 52, { width: W / 2 })
  doc.fontSize(18).font('Helvetica-Bold').text('Purchase Order', L, headTop + 8, { width: W, align: 'right' })
  doc.font('Helvetica').fontSize(8)
  doc.y = headTop + 78

  // ── Two-column: Vendor Details (left) | PO Details (right) ──
  const colGap = 16
  const colW = (W - colGap) / 2
  const rightX = L + colW + colGap
  const blockTop = doc.y

  sectionBar(doc, 'Vendor Details', L, blockTop, colW)
  sectionBar(doc, 'PO Details', rightX, blockTop, colW)
  let ly = blockTop + 16, ry = blockTop + 16
  const v = d.vendor
  ly = kv(doc, 'Name', D(v.name), L, ly, colW)
  ly = kv(doc, 'Address', D(v.address), L, ly, colW)
  ly = kv(doc, 'Postal Code', D(v.postalCode), L, ly, colW)
  ly = kv(doc, 'GSTIN', D(v.gstin), L, ly, colW)
  ly = kv(doc, 'PAN', D(v.pan), L, ly, colW)
  ly = kv(doc, 'Contact Person', D(v.contactPerson), L, ly, colW)
  ly = kv(doc, 'Contact Email', D(v.contactEmail), L, ly, colW)
  ly = kv(doc, 'Contact Phone', D(v.contactPhone), L, ly, colW)
  const m = d.meta
  ry = kv(doc, 'PO No', D(m.poNumber), rightX, ry, colW)
  ry = kv(doc, 'PO Date', D(m.poDate), rightX, ry, colW)
  ry = kv(doc, 'PO Release Date', D(m.releaseDate), rightX, ry, colW)
  ry = kv(doc, 'Payment Terms', D(m.paymentTerms), rightX, ry, colW)
  ry = kv(doc, 'Expected Delivery Date', D(m.expectedDeliveryDate), rightX, ry, colW)
  ry = kv(doc, 'PO Expiry Date', D(m.expiryDate), rightX, ry, colW)
  ry = kv(doc, 'Status', D(m.status), rightX, ry, colW)
  doc.y = Math.max(ly, ry) + 10

  // ── Two-column: Billing | Shipping (buyer = us) ──
  const addrTop = doc.y
  sectionBar(doc, 'Billing Address', L, addrTop, colW)
  sectionBar(doc, 'Shipping Address', rightX, addrTop, colW)
  const billing = D(d.company.billingAddress)
  const shipping = D(d.company.shippingAddress || d.company.billingAddress)
  const buyerHead = `${D(d.company.legalName)}\nGSTIN: ${D(d.company.gstin)}\n`
  doc.fontSize(8).font('Helvetica')
  doc.text(buyerHead + billing, L, addrTop + 16, { width: colW })
  const ay1 = doc.y
  doc.text(buyerHead + shipping, rightX, addrTop + 16, { width: colW })
  doc.y = Math.max(ay1, doc.y) + 12

  // ── Line items table ──
  // Columns sized to fit A4 portrait; priced/tax columns render placeholders for now.
  const cols: { label: string; w: number; align?: 'left' | 'right' }[] = [
    { label: 'Sr', w: 18 }, { label: 'Item Description', w: 120 }, { label: 'SKU', w: 52 },
    { label: 'HSN', w: 34 }, { label: 'COO', w: 24 }, { label: 'Qty', w: 30, align: 'right' },
    { label: 'MRP', w: 32, align: 'right' }, { label: 'Unit Cost', w: 38, align: 'right' },
    { label: 'Taxable', w: 40, align: 'right' }, { label: 'CGST', w: 32, align: 'right' },
    { label: 'SGST', w: 32, align: 'right' }, { label: 'IGST', w: 28, align: 'right' },
    { label: 'CESS', w: 28, align: 'right' }, { label: 'Total', w: 0, align: 'right' },
  ]
  const fixed = cols.reduce((s, c) => s + c.w, 0)
  cols[cols.length - 1].w = W - fixed   // Total takes the remainder

  doc.fontSize(7).font('Helvetica-Bold')
  tableRow(doc, cols, cols.map(c => c.label), L, doc.y, true)
  doc.font('Helvetica')
  d.lines.forEach((ln, i) => {
    if (doc.y > doc.page.height - 120) { doc.addPage(); tableRow(doc, cols, cols.map(c => c.label), L, doc.y, true) }
    tableRow(doc, cols, [
      String(i + 1), D(ln.name), D(ln.sku), D(ln.hsn), D(ln.coo), String(ln.qty),
      N(ln.mrp), N(ln.unitCost), N(ln.taxable), N(ln.cgst), N(ln.sgst), N(ln.igst), N(ln.cess), N(ln.total),
    ], L, doc.y, false)
  })
  doc.y += 8

  // ── Totals + amount in words (placeholders until pricing exists) ──
  doc.fontSize(8).font('Helvetica-Bold')
  doc.text(`Total Amount (INR): ${PH}`, L, doc.y, { width: W, align: 'right' })
  doc.text(`Grand Total (INR): ${PH}`, L, doc.y, { width: W, align: 'right' })
  doc.font('Helvetica').text(`Amount in Words: ${PH}`, L, doc.y + 2, { width: W })
  doc.moveDown(1)

  // ── Signature row ──
  const sigTop = doc.y
  const sigW = (W - 2 * colGap) / 3
  ;['Prepared By', 'Verified By', 'Authorised Signature'].forEach((label, i) => {
    const x = L + i * (sigW + colGap)
    doc.moveTo(x, sigTop + 28).lineTo(x + sigW, sigTop + 28).strokeColor('#999').stroke()
    doc.fillColor('#000').fontSize(8).text(label, x, sigTop + 32, { width: sigW, align: 'center' })
  })
  doc.y = sigTop + 50

  doc.fontSize(7).fillColor('#555')
    .text('Note: This is an electronically generated document hence does not require any physical signature', L, doc.y, { width: W })
  doc.fillColor('#000').moveDown(0.5)

  // ── Terms & conditions ──
  doc.fontSize(8).font('Helvetica-Bold').text('The PO is subject to the following terms and conditions:', { width: W })
  doc.font('Helvetica').fontSize(7)
  TERMS.forEach((t, i) => doc.text(`${i + 1}. ${t}`, { width: W }))

  doc.end()
}

// A grey section header bar with a label.
function sectionBar(doc: PDFKit.PDFDocument, label: string, x: number, y: number, w: number): void {
  doc.rect(x, y, w, 13).fill('#e5e7eb')
  doc.fillColor('#111').fontSize(8).font('Helvetica-Bold').text(label, x + 4, y + 3, { width: w - 8 })
  doc.fillColor('#000').font('Helvetica')
}

// A "Label: value" row inside a column; returns the new y.
function kv(doc: PDFKit.PDFDocument, label: string, value: string, x: number, y: number, w: number): number {
  const labelW = 92
  doc.fontSize(8).font('Helvetica-Bold').text(`${label}:`, x + 2, y, { width: labelW })
  doc.font('Helvetica').text(value, x + 2 + labelW, y, { width: w - labelW - 4 })
  return Math.max(doc.y, y + 11)
}

// One table row across the fixed columns; draws a bottom rule. Header rows get a grey fill.
function tableRow(
  doc: PDFKit.PDFDocument, cols: { w: number; align?: 'left' | 'right' }[],
  cells: string[], x0: number, y: number, header: boolean,
): void {
  const rowH = header ? 13 : 14
  const totalW = cols.reduce((s, c) => s + c.w, 0)
  if (header) { doc.rect(x0, y, totalW, rowH).fill('#e5e7eb'); doc.fillColor('#111') } else { doc.fillColor('#000') }
  let x = x0
  cols.forEach((c, i) => {
    doc.text(cells[i] ?? '', x + 2, y + 3, { width: c.w - 4, align: c.align ?? 'left', lineBreak: false, ellipsis: true })
    x += c.w
  })
  doc.strokeColor('#ddd').moveTo(x0, y + rowH).lineTo(x0 + totalW, y + rowH).stroke()
  doc.fillColor('#000')
  doc.y = y + rowH
}
