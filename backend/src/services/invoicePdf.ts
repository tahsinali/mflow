import PDFDocument from 'pdfkit'
import { D, N } from './pdfPrimitives'
import { amountInWords } from './amountInWords'

// The tax invoice we issue at dispatch. ONE layout for every client (Tahsin 2026-10-13) — the mill
// previously sent three different column sets depending on who was buying, which meant three things to
// keep correct. The only per-client variation left is the UPC column, which MOKSH/NOICE require and
// nobody else prints.
//
// Renders ONLY from the snapshot handed in, never from live masters, so re-downloading an invoice
// months later gives back exactly the document that was issued. The caller builds that snapshot at the
// moment of dispatch; see services/invoiceSnapshot.ts.

export interface InvoiceLine {
  itemName: string
  quantity: number
  hsn: string | null
  upc: string | null
  taxableValue: number        // PER UNIT, ex-tax (the "Landing"/"Unit Cost" of the older layouts)
  mrp: number | null
  totalTaxableValue: number   // quantity x taxableValue
  gstRate: number             // % — drives the GST matrix; not printed per line
}

export interface InvoiceSnapshot {
  invoiceNo: string
  invoiceDate: Date | string
  seller: { legalName?: string; address?: string; gstin?: string; pan?: string; cin?: string; phone?: string; email?: string; website?: string }
  buyer: { customerCode?: string | null; name?: string; address?: string; gstin?: string; stateName?: string; country?: string; pin?: string }
  shipTo?: { address?: string | null } | null
  notes?: string | null
  stateName?: string | null
  cityName?: string | null
  placeOfSupply?: string | null
  poNumber?: string | null
  showUpc: boolean            // MOKSH/NOICE only
  gstMode: 'intra' | 'inter'  // intra -> CGST+SGST, inter -> IGST
  lines: InvoiceLine[]
  // The dispatch was undone (PO cancelled — services/cancelShipped): printed CANCELLED, number kept.
  cancelled?: boolean
  // Brand mark, read LIVE at render rather than stored on each invoice. Everything else here is
  // snapshotted because changing it would alter what the document says was charged; a logo says
  // nothing about the charge, and copying tens of KB of base64 onto every invoice to freeze a mark
  // that changes once in years is a poor trade. A re-rendered old invoice carries today's logo.
  logo?: { data?: string | null; contentType?: string | null } | null
}

const ddmmmyyyy = (d: Date | string) => {
  // Calendar date in IST — an invoice issued at 01:00 IST belongs to that IST day.
  const ist = new Date(new Date(d).getTime() + 5.5 * 3600_000)
  const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  return `${ist.getUTCDate()} ${M[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`
}
const money = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const round2 = (n: number) => Math.round(n * 100) / 100

// The rate bands the invoice always prints, present or not — a GST officer reads the matrix as a
// complete statement, so a band with no supply shows as a dash rather than being omitted.
export const GST_BANDS = [0, 5, 12, 18, 28]

export function gstMatrix(lines: InvoiceLine[], gstMode: 'intra' | 'inter') {
  return GST_BANDS.map(band => {
    const taxable = round2(lines.filter(l => Number(l.gstRate) === band).reduce((s, l) => s + l.totalTaxableValue, 0))
    const tax = round2(taxable * band / 100)
    // Intra-state splits the rate down the middle into CGST + SGST; inter-state is one IGST line. Never
    // both — printing a value in all three would overstate the tax on the face of the document.
    //
    // Each half is rounded on its OWN, so both print the same figure (8,149.84 at 5% shows 203.75 and
    // 203.75, as the mill's issued invoices do). The halves are display values: the invoice total is
    // built from `tax`, never from cgst+sgst, or the half-paisa each one gained in rounding would be
    // charged to the customer — on MS0742 that is the difference between the correct ₹8,557.33 and a
    // wrong ₹8,557.34.
    const half = round2(tax / 2)
    return {
      band,
      taxable,
      tax,
      cgst: gstMode === 'intra' ? half : 0,
      sgst: gstMode === 'intra' ? half : 0,
      igst: gstMode === 'inter' ? tax : 0,
      cess: 0,
    }
  })
}

export function invoiceTotals(lines: InvoiceLine[], gstMode: 'intra' | 'inter') {
  const matrix = gstMatrix(lines, gstMode)
  const taxable = round2(matrix.reduce((s, r) => s + r.taxable, 0))
  const tax = round2(matrix.reduce((s, r) => s + r.tax + r.cess, 0))   // NOT cgst+sgst — see gstMatrix
  return { matrix, taxableTotal: taxable, taxTotal: tax, invoiceTotal: round2(taxable + tax), units: lines.reduce((s, l) => s + l.quantity, 0) }
}

// One invoice, painted into an already-open document starting at the current page. Split out of
// renderInvoicePdf so a multi-PO dispatch can append each PO's own invoice into a single file — the
// client gets one PDF, and each PO still gets its own numbered tax invoice, which is what the
// receivable, the GRN and the GST return are all keyed to.
function drawInvoice(doc: PDFKit.PDFDocument, inv: InvoiceSnapshot): void {
  const L = doc.page.margins.left
  const W = doc.page.width - doc.page.margins.left - doc.page.margins.right
  const R = L + W
  const t = invoiceTotals(inv.lines, inv.gstMode)

  // ── Seller letterhead ──────────────────────────────────────────────────────────────────────────
  // Logo sits in the top-RIGHT corner, out of the text flow: drawn at a fixed y and never advancing
  // doc.y, so the address block starts at the top of the page instead of being pushed down the height
  // of the image. The text is width-capped to the left of it so the two can never overlap.
  const LOGO_W = 110, LOGO_H = 40, LOGO_GAP = 12
  const headTop = doc.y
  let textWidth = W
  if (inv.logo?.data) {
    try {
      doc.image(Buffer.from(inv.logo.data, 'base64'), R - LOGO_W, headTop, { fit: [LOGO_W, LOGO_H], align: 'right' })
      textWidth = W - LOGO_W - LOGO_GAP
    } catch { /* unreadable logo — the letterhead below still identifies us, full width */ }
  }
  doc.fontSize(12).font('Helvetica-Bold').text(D(inv.seller.legalName), L, headTop, { width: textWidth })
  doc.fontSize(7.5).font('Helvetica')
  for (const line of String(inv.seller.address ?? '').split('\n').filter(Boolean)) doc.text(line, L, doc.y, { width: textWidth })
  const contact = [inv.seller.phone ? `Phone: ${inv.seller.phone}` : '', inv.seller.email ? `Email: ${inv.seller.email}` : '', inv.seller.website ? `Website: ${inv.seller.website}` : ''].filter(Boolean).join(', ')
  if (contact) doc.text(contact, L, doc.y, { width: textWidth })
  if (inv.seller.cin) doc.text(`CIN : ${inv.seller.cin}`, L, doc.y, { width: textWidth })
  doc.text(`GSTIN : ${D(inv.seller.gstin)}${inv.seller.pan ? `, PAN : ${inv.seller.pan}` : ''}`, L, doc.y, { width: textWidth })
  // Never let the next block start above the logo, in case the text ran shorter than the image.
  if (inv.logo?.data) doc.y = Math.max(doc.y, headTop + LOGO_H)

  doc.moveDown(0.6)
  if (inv.cancelled) doc.fillColor('#b91c1c')
  doc.fontSize(13).font('Helvetica-Bold').text(inv.cancelled ? 'Tax Invoice (CANCELLED)' : 'Tax Invoice', L, doc.y, { width: W, align: 'center' })
  doc.fillColor('black')
  doc.moveDown(0.4)

  // ── Invoice + buyer identity ───────────────────────────────────────────────────────────────────
  const pair = (l1: string, v1: string, l2: string, v2: string) => {
    const y = doc.y
    doc.fontSize(8).font('Helvetica-Bold').text(l1, L, y, { width: 90, continued: false })
    doc.font('Helvetica').text(v1, L + 92, y, { width: W / 2 - 100 })
    const after = doc.y
    doc.font('Helvetica-Bold').text(l2, L + W / 2, y, { width: 90 })
    doc.font('Helvetica').text(v2, L + W / 2 + 92, y, { width: W / 2 - 100 })
    doc.y = Math.max(after, doc.y)
  }
  pair('Invoice Number:', inv.invoiceNo, 'Invoice Date:', ddmmmyyyy(inv.invoiceDate))
  pair('State Name:', D(inv.stateName), 'City Name:', D(inv.cityName))
  pair('Customer Code:', D(inv.buyer.customerCode), 'Place of Supply:', D(inv.placeOfSupply))

  doc.moveDown(0.3)
  const by = doc.y
  doc.fontSize(8).font('Helvetica-Bold').text('Name:', L, by, { width: 44 })
  doc.font('Helvetica').text(D(inv.buyer.name), L + 46, by, { width: W * 0.6 })
  for (const line of String(inv.buyer.address ?? '').split('\n').filter(Boolean)) doc.text(line, L + 46, doc.y, { width: W * 0.6 })
  // State name and Pin print only when we actually hold them. ClientTerms carries neither for any
  // client today, so the line read "State name: —    Country: India    Pin: —" on every invoice —
  // three em-dashes of nothing on the face of a tax document. The fields stay in the snapshot: fill
  // them in on the client and they appear again.
  const buyerPlace = [inv.buyer.stateName ? `State name: ${inv.buyer.stateName}` : '', inv.buyer.country ? `Country: ${inv.buyer.country}` : '', inv.buyer.pin ? `Pin: ${inv.buyer.pin}` : ''].filter(Boolean).join('    ')
  if (buyerPlace) doc.text(buyerPlace, L + 46, doc.y, { width: W * 0.8 })
  doc.font('Helvetica-Bold').text(`GSTIN: ${D(inv.buyer.gstin)}`, L + 46, doc.y, { width: W * 0.6 })
  if (inv.poNumber) doc.font('Helvetica').text(`PO ${inv.poNumber}`, L + 46, doc.y, { width: W * 0.6 })
  // Ship To: the delivery address from the PO. Printed only when the PO carried one — an invoice for a
  // PO with no delivery block, or one issued before this was captured, reads exactly as it always has.
  const shipLines = String(inv.shipTo?.address ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  if (shipLines.length) {
    doc.moveDown(0.3)
    const sy = doc.y
    doc.fontSize(8).font('Helvetica-Bold').text('Ship To:', L, sy, { width: 44 })
    doc.font('Helvetica').text(shipLines[0], L + 46, sy, { width: W * 0.6 })
    for (const line of shipLines.slice(1)) doc.text(line, L + 46, doc.y, { width: W * 0.6 })
  }
  const notes = String(inv.notes ?? '').trim()
  if (notes) {
    doc.moveDown(0.3)
    const ny = doc.y
    doc.fontSize(8).font('Helvetica-Bold').text('Notes:', L, ny, { width: 44 })
    doc.font('Helvetica').text(notes, L + 46, ny, { width: W - 46 })
  }

  // ── Line items ─────────────────────────────────────────────────────────────────────────────────
  // Column widths are built for the layout actually in use: the UPC column only exists for the clients
  // that print one, and its width is redistributed to Item Name for everyone else rather than left as
  // a gap.
  doc.moveDown(0.6)
  const cols = inv.showUpc
    ? [{ k: 'sr', t: 'Sr. No', w: 34, a: 'left' }, { k: 'name', t: 'Item Name', w: 160, a: 'left' },
       { k: 'qty', t: 'Quantity', w: 48, a: 'right' }, { k: 'hsn', t: 'HSN Code', w: 56, a: 'left' },
       { k: 'upc', t: 'UPC', w: 50, a: 'left' }, { k: 'tv', t: 'Taxable Value', w: 62, a: 'right' },
       { k: 'mrp', t: 'MRP', w: 42, a: 'right' }, { k: 'ttv', t: 'Total Taxable Value', w: 71, a: 'right' }]
    : [{ k: 'sr', t: 'Sr. No', w: 34, a: 'left' }, { k: 'name', t: 'Item Name', w: 210, a: 'left' },
       { k: 'qty', t: 'Quantity', w: 48, a: 'right' }, { k: 'hsn', t: 'HSN Code', w: 56, a: 'left' },
       { k: 'tv', t: 'Taxable Value', w: 62, a: 'right' },
       { k: 'mrp', t: 'MRP', w: 42, a: 'right' }, { k: 'ttv', t: 'Total Taxable Value', w: 71, a: 'right' }]

  const drawRow = (cells: Record<string, string>, opts: { bold?: boolean; rule?: boolean } = {}) => {
    const y = doc.y
    doc.fontSize(7.5).font(opts.bold ? 'Helvetica-Bold' : 'Helvetica')
    let x = L
    let tallest = y
    for (const c of cols) {
      doc.text(cells[c.k] ?? '', x + 2, y + 3, { width: c.w - 4, align: c.a as 'left' | 'right' })
      tallest = Math.max(tallest, doc.y)
      x += c.w
    }
    doc.y = tallest + 3
    if (opts.rule) doc.moveTo(L, doc.y).lineTo(R, doc.y).lineWidth(0.5).strokeColor('#999').stroke()
  }

  doc.moveTo(L, doc.y).lineTo(R, doc.y).lineWidth(0.5).strokeColor('#999').stroke()
  drawRow(Object.fromEntries(cols.map(c => [c.k, c.t])), { bold: true, rule: true })
  inv.lines.forEach((l, i) => drawRow({
    sr: String(i + 1), name: D(l.itemName), qty: String(l.quantity), hsn: D(l.hsn), upc: D(l.upc),
    tv: N(l.taxableValue), mrp: l.mrp == null ? '—' : money(l.mrp), ttv: money(l.totalTaxableValue),
  }, { rule: true }))
  // Total row — quantities and money only; the per-item columns have nothing to total.
  drawRow({ sr: '', name: 'Total', qty: String(t.units), hsn: '', upc: '', tv: '', mrp: '', ttv: money(t.taxableTotal) }, { bold: true, rule: true })

  // ── GST matrix ─────────────────────────────────────────────────────────────────────────────────
  doc.moveDown(0.8)
  const mcols = [{ t: 'Tax %', w: 52, a: 'left' }, { t: 'Taxable value', w: 96, a: 'right' },
                 { t: 'CGST', w: 76, a: 'right' }, { t: 'SGST', w: 76, a: 'right' },
                 { t: 'IGST', w: 76, a: 'right' }, { t: 'Cess', w: 76, a: 'right' }]
  const mRow = (cells: string[], bold = false) => {
    const y = doc.y
    doc.fontSize(7.5).font(bold ? 'Helvetica-Bold' : 'Helvetica')
    let x = L
    cells.forEach((c, i) => { doc.text(c, x + 2, y + 3, { width: mcols[i].w - 4, align: mcols[i].a as 'left' | 'right' }); x += mcols[i].w })
    doc.y = y + 14
    doc.moveTo(L, doc.y).lineTo(L + mcols.reduce((s, c) => s + c.w, 0), doc.y).lineWidth(0.5).strokeColor('#999').stroke()
  }
  doc.moveTo(L, doc.y).lineTo(L + mcols.reduce((s, c) => s + c.w, 0), doc.y).lineWidth(0.5).strokeColor('#999').stroke()
  mRow(mcols.map(c => c.t), true)
  // A zero band prints as a dash, not 0.00 — "nothing supplied at this rate" and "supplied at zero
  // value" are different statements and the older invoices distinguish them this way.
  // "Rs." not "₹": PDFKit's built-in Helvetica is WinAnsi-encoded and has no glyph for U+20B9 — it
  // printed a superscript "1" on every invoice we have issued. Rendering the symbol would mean
  // shipping a Unicode TTF with the container; "Rs." is standard on an Indian tax invoice and costs
  // nothing. Keep the two spellings below in step.
  const dash = (n: number) => (n === 0 ? 'Rs.       -' : `Rs. ${money(n)}`)
  for (const r of t.matrix) mRow([`${r.band}%`, dash(r.taxable), dash(r.cgst), dash(r.sgst), dash(r.igst), dash(r.cess)])

  // ── Totals, words, declaration, signature ──────────────────────────────────────────────────────
  doc.moveDown(0.6)
  doc.fontSize(9).font('Helvetica-Bold').text(`Total invoice value: Rs. ${money(t.invoiceTotal)}`, L, doc.y, { width: W })
  doc.fontSize(8).font('Helvetica').text(`Total invoice value (Words): ${amountInWords(t.invoiceTotal)}`, L, doc.y + 3, { width: W * 0.72 })
  doc.text('GST payable under reverse charge: No', L, doc.y + 2, { width: W })

  doc.moveDown(0.8)
  // The width on a `continued` run carries to everything appended after it — a 60pt label width was
  // wrapping the whole declaration into a one-word-wide column down the left margin.
  doc.fontSize(7.5).font('Helvetica-Bold').text('Declaration:', L, doc.y, { width: W, continued: true })
    .font('Helvetica').text(' We declare that this invoice shows the actual price of the goods and services and that all particulars are true and correct.', { width: W })

  doc.moveDown(1.4)
  const sy = doc.y
  doc.fontSize(8).font('Helvetica-Bold').text(`FOR ${String(inv.seller.legalName ?? '').toUpperCase()}`, L, sy, { width: W, align: 'right' })
  doc.font('Helvetica').text('Authorised Signatory', L, sy + 34, { width: W, align: 'right' })
  doc.fontSize(7).fillColor('#666').text('*E- invoice not applicable', L, sy + 52, { width: W })
  doc.fillColor('#000')
}

// Collect a PDFKit document into a Buffer.
function finish(doc: PDFKit.PDFDocument): Promise<Buffer> {
  const chunks: Buffer[] = []
  doc.on('data', c => chunks.push(c))
  const done = new Promise<Buffer>(resolve => doc.on('end', () => resolve(Buffer.concat(chunks))))
  doc.end()
  return done
}

export function renderInvoicePdf(inv: InvoiceSnapshot): Promise<Buffer> {
  const stamp = new Date(inv.invoiceDate)
  const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `Tax Invoice ${inv.invoiceNo}`, CreationDate: stamp, ModDate: stamp } })
  drawInvoice(doc, inv)
  return finish(doc)
}

// Several invoices in ONE file, each starting on its own page, in the order given. Used when a
// dispatch covers more than one PO for the same client: the operator sends one attachment instead of
// chasing N downloads, but nothing is merged — every PO keeps its own invoice number, its own GST
// matrix and its own total, exactly as if it had been raised on its own.
export function renderInvoicesPdf(invs: InvoiceSnapshot[]): Promise<Buffer> {
  if (!invs.length) throw new Error('no_invoices')
  if (invs.length === 1) return renderInvoicePdf(invs[0])
  const stamp = new Date(invs[0].invoiceDate)
  const title = `Tax Invoices ${invs[0].invoiceNo}-${invs[invs.length - 1].invoiceNo}`
  const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: title, CreationDate: stamp, ModDate: stamp } })
  invs.forEach((inv, i) => {
    // The constructor already opened page 1 — only the 2nd invoice onward needs a new one, or the
    // file would start with a blank page.
    if (i > 0) doc.addPage()
    drawInvoice(doc, inv)
  })
  return finish(doc)
}
