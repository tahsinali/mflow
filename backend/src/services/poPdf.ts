import PDFDocument from 'pdfkit'
import type { Response } from 'express'

export type PoPdfData = {
  poNumber: string; date: string; orgName: string
  vendor: { name: string; address?: string; gstin?: string; contact?: string }
  lines: { name: string; qtyOrdered: number; unit: string }[]
}

// Stream a one-page purchase-order PDF to the HTTP response.
export function streamPoPdf(res: Response, d: PoPdfData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 50 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${d.poNumber}.pdf"`)
  doc.pipe(res)

  doc.fontSize(18).text(d.orgName, { align: 'left' })
  doc.fontSize(14).text('Purchase Order', { align: 'right' })
  doc.moveDown(0.5).fontSize(10)
  doc.text(`PO Number: ${d.poNumber}`)
  doc.text(`Date: ${d.date}`)
  doc.moveDown()

  doc.fontSize(11).text('Vendor', { underline: true })
  doc.fontSize(10).text(d.vendor.name)
  if (d.vendor.address) doc.text(d.vendor.address)
  if (d.vendor.gstin) doc.text(`GSTIN: ${d.vendor.gstin}`)
  if (d.vendor.contact) doc.text(`Contact: ${d.vendor.contact}`)
  doc.moveDown()

  doc.fontSize(11).text('Items', { underline: true })
  doc.moveDown(0.3).fontSize(10)
  d.lines.forEach((l, i) => doc.text(`${i + 1}. ${l.name} — ${l.qtyOrdered} ${l.unit}`))

  doc.end()
}
