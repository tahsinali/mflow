// Shared PDFKit layout primitives, factored out of poPdf.ts so the procurement PO, the M6 delivery
// challan, and the M6 tax invoice all render with identical helpers.

export const PH = '—'
export const D = (v: unknown): string => (v === undefined || v === null || v === '') ? PH : String(v)
export const N = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v)) ? v.toFixed(2) : PH

// A grey section header bar with a label.
export function sectionBar(doc: PDFKit.PDFDocument, label: string, x: number, y: number, w: number): void {
  doc.rect(x, y, w, 13).fill('#e5e7eb')
  doc.fillColor('#111').fontSize(8).font('Helvetica-Bold').text(label, x + 4, y + 3, { width: w - 8 })
  doc.fillColor('#000').font('Helvetica')
}

// A "Label: value" row inside a column; returns the new y.
export function kv(doc: PDFKit.PDFDocument, label: string, value: string, x: number, y: number, w: number): number {
  const labelW = 92
  doc.fontSize(8).font('Helvetica-Bold').text(`${label}:`, x + 2, y, { width: labelW })
  doc.font('Helvetica').text(value, x + 2 + labelW, y, { width: w - labelW - 4 })
  return Math.max(doc.y, y + 11)
}

// One table row across the fixed columns; draws a bottom rule. Header rows get a grey fill.
export function tableRow(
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
