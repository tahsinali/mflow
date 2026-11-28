import PDFDocument from 'pdfkit'
import { sectionBar, kv, tableRow, D, N } from './pdfPrimitives'
import { amountInWords } from './amountInWords'

// The credit note we issue (D25: plain). Renders ONLY from the snapshot written at confirmation (D13) — never
// from live Company Profile / ClientTerms / challans — and pins the PDF's own timestamps to the confirmation
// instant, so a re-download months later is byte-identical to what was first sent.
// Fields per CGST Rule 53(1A): supplier + recipient name/address/GSTIN, nature of document, serial no + date,
// the original invoice's number + date, taxable value, rate and amount of tax, signature line.

const ddmmyyyy = (d: Date | string | null | undefined) => {
  if (!d) return '—'
  // Calendar date in IST — a credit note confirmed at 01:00 IST belongs to that IST day.
  const ist = new Date(new Date(d).getTime() + 5.5 * 3600_000)
  return `${String(ist.getUTCDate()).padStart(2, '0')}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${ist.getUTCFullYear()}`
}
// Debit-note dates are stored as UTC-midnight calendar days (parseDdMmYyyy), not instants.
const calDay = (d: Date | string | null | undefined) => {
  if (!d) return '—'
  const x = new Date(d)
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`
}

export function renderCreditNotePdf(cn: any): Promise<Buffer> {
  const stamp = new Date(cn.confirmedAt ?? cn.creditNoteDate)
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Credit Note ${cn.creditNoteNo}`, CreationDate: stamp, ModDate: stamp } })
  const chunks: Buffer[] = []
  doc.on('data', c => chunks.push(c))
  const done = new Promise<Buffer>(resolve => doc.on('end', () => resolve(Buffer.concat(chunks))))

  const L = doc.page.margins.left
  const W = doc.page.width - doc.page.margins.left - doc.page.margins.right
  const top = doc.y

  // ── Header: us (left), title (right) ──
  doc.fontSize(11).font('Helvetica-Bold').text(D(cn.seller?.legalName), L, top, { width: W * 0.6 })
  doc.fontSize(8).font('Helvetica').text(D(cn.seller?.address), L, doc.y + 2, { width: W * 0.6 })
  doc.text(`GSTIN: ${D(cn.seller?.gstin)}`, L, doc.y + 2, { width: W * 0.6 })
  const leftBottom = doc.y
  const nonGst = cn.kind === 'non_gst'
  doc.fontSize(18).font('Helvetica-Bold').text('CREDIT NOTE', L, top, { width: W, align: 'right' })
  // A promotion discount the client deducted, answered without GST: say so on the face of it.
  if (nonGst) doc.fontSize(8).font('Helvetica').text('Non-GST credit note: no tax is adjusted', L, top + 22, { width: W, align: 'right' })
  doc.y = Math.max(leftBottom, top + (nonGst ? 40 : 30)) + 14

  // ── Two columns: Issued to (left) | Credit note details (right) ──
  const gap = 16, colW = (W - gap) / 2, rightX = L + colW + gap
  const blockTop = doc.y
  sectionBar(doc, 'Issued to', L, blockTop, colW)
  sectionBar(doc, 'Credit Note Details', rightX, blockTop, colW)
  let ly = blockTop + 16, ry = blockTop + 16
  ly = kv(doc, 'Name', D(cn.party?.name), L, ly, colW)
  ly = kv(doc, 'Address', D(cn.party?.address), L, ly, colW)
  ly = kv(doc, 'GSTIN', D(cn.party?.gstin), L, ly, colW)
  ry = kv(doc, 'Credit Note No', D(cn.creditNoteNo), rightX, ry, colW)
  ry = kv(doc, 'Credit Note Date', ddmmyyyy(cn.creditNoteDate), rightX, ry, colW)
  ry = kv(doc, 'Original Invoice No', D(cn.invoiceNo), rightX, ry, colW)
  ry = kv(doc, 'Original Invoice Date', ddmmyyyy(cn.invoiceDate), rightX, ry, colW)
  ry = kv(doc, 'Against Debit Note', `${D(cn.debitNote?.number)} dated ${calDay(cn.debitNote?.date)}`, rightX, ry, colW)
  if (cn.debitNote?.poNo) ry = kv(doc, 'Customer PO', D(cn.debitNote.poNo), rightX, ry, colW)
  doc.y = Math.max(ly, ry) + 14

  if (nonGst) {
    const cols = [{ w: 18 }, { w: 300 }, { w: 60, align: 'right' as const }, { w: 70, align: 'right' as const }, { w: 67, align: 'right' as const }]
    doc.fontSize(7.5).font('Helvetica-Bold')
    tableRow(doc, cols, ['#', 'Description', 'Qty', 'Rate', 'Amount'], L, doc.y, true)
    doc.font('Helvetica')
    ;(cn.lines ?? []).forEach((l: any, i: number) => tableRow(doc, cols, [String(i + 1), D(l.productLabel), String(l.units), String(l.rate), N(l.taxable)], L, doc.y, false))
    const t = cn.totals ?? {}
    const tx = L + W - 200
    let ty = doc.y + 10
    const totalRow = (label: string, value: string, bold = false) => {
      doc.fontSize(8.5).font(bold ? 'Helvetica-Bold' : 'Helvetica')
      doc.text(label, tx, ty, { width: 120 }); doc.text(value, tx + 120, ty, { width: 80, align: 'right' })
      ty += 13
    }
    totalRow('Sub total', N(t.taxable))
    if (t.adjustment) totalRow('Adjustment', N(t.adjustment))
    totalRow('Total credit (Rs.)', N(t.total), true)
    doc.font('Helvetica').fontSize(8).text(`Amount in words: ${amountInWords(t.total ?? 0)}`, L, ty + 6, { width: W })
    const sy = doc.y + 40
    doc.fontSize(8.5).font('Helvetica-Bold').text(`For ${D(cn.seller?.legalName)}`, L, sy, { width: W, align: 'right' })
    doc.font('Helvetica').text('Authorised Signatory', L, sy + 36, { width: W, align: 'right' })
    doc.end()
    return done
  }

  // ── Lines ──
  const inter = cn.gstMode === 'inter'
  const cols = inter
    ? [{ w: 18 }, { w: 175 }, { w: 50 }, { w: 34, align: 'right' as const }, { w: 50, align: 'right' as const }, { w: 62, align: 'right' as const }, { w: 30, align: 'right' as const }, { w: 50, align: 'right' as const }, { w: 46, align: 'right' as const }]
    : [{ w: 18 }, { w: 155 }, { w: 46 }, { w: 30, align: 'right' as const }, { w: 46, align: 'right' as const }, { w: 58, align: 'right' as const }, { w: 28, align: 'right' as const }, { w: 44, align: 'right' as const }, { w: 44, align: 'right' as const }, { w: 46, align: 'right' as const }]
  const head = inter
    ? ['#', 'Description', 'HSN', 'Qty', 'Rate', 'Taxable', 'GST%', 'IGST', 'Total']
    : ['#', 'Description', 'HSN', 'Qty', 'Rate', 'Taxable', 'GST%', 'CGST', 'SGST', 'Total']
  doc.fontSize(7.5).font('Helvetica-Bold')
  tableRow(doc, cols, head, L, doc.y, true)
  doc.font('Helvetica')
  ;(cn.lines ?? []).forEach((l: any, i: number) => {
    const tax = inter ? [N(l.igst)] : [N(l.cgst), N(l.sgst)]
    const lineTotal = (l.taxable ?? 0) + (l.cgst ?? 0) + (l.sgst ?? 0) + (l.igst ?? 0)
    tableRow(doc, cols, [String(i + 1), D(l.productLabel), D(l.hsn), String(l.units), String(l.rate), N(l.taxable), `${l.gstRate}%`, ...tax, N(lineTotal)], L, doc.y, false)
  })

  // ── Totals (the debit note's own totals, D6) ──
  const t = cn.totals ?? {}
  const tx = L + W - 200
  let ty = doc.y + 10
  const totalRow = (label: string, value: string, bold = false) => {
    doc.fontSize(8.5).font(bold ? 'Helvetica-Bold' : 'Helvetica')
    doc.text(label, tx, ty, { width: 120 }); doc.text(value, tx + 120, ty, { width: 80, align: 'right' })
    ty += 13
  }
  totalRow('Taxable value', N(t.taxable))
  if (inter) totalRow('IGST', N(t.igst))
  else { totalRow('CGST', N(t.cgst)); totalRow('SGST', N(t.sgst)) }
  totalRow('Total credit (Rs.)', N(t.total), true)
  doc.font('Helvetica').fontSize(8).text(`Amount in words: ${amountInWords(t.total ?? 0)}`, L, ty + 6, { width: W })

  // ── Signature ──
  const sy = doc.y + 40
  doc.fontSize(8.5).font('Helvetica-Bold').text(`For ${D(cn.seller?.legalName)}`, L, sy, { width: W, align: 'right' })
  doc.font('Helvetica').text('Authorised Signatory', L, sy + 36, { width: W, align: 'right' })

  doc.end()
  return done
}
