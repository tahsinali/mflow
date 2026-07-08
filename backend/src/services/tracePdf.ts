import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import type { TraceResult } from './traceAssembly'

// Render a batch traceability report PDF. Mirrors the pdfkit setup/letterhead style of
// services/poPdf.ts. Same assembled data as the on-screen view → the two can't drift.

const PH = '—'
const D = (v: unknown): string => (v === undefined || v === null || v === '') ? PH : String(v)
const dt = (v: unknown): string => {
  if (!v) return PH
  const d = new Date(v as any)
  if (isNaN(d.getTime())) return PH
  // Local IST, matching the on-screen page (en-IN) rather than raw UTC.
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const pretty = (s: unknown): string => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
const kvLine = (obj: Record<string, unknown>): string =>
  Object.entries(obj || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${pretty(k)}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join('   ')

export function streamTracePdf(res: Response, t: TraceResult): void {
  const job = t.job
  const code = job.batchCode || job.shortId || 'batch'
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="trace-${String(code).replace(/[^\w.-]/g, '_')}.pdf"`)
  doc.pipe(res)

  const L = doc.page.margins.left
  const R = doc.page.width - doc.page.margins.right
  const W = R - L

  // ── Header ──
  const headTop = doc.y
  if (t.company.logoData) {
    try { doc.image(Buffer.from(t.company.logoData, 'base64'), L, headTop, { fit: [110, 44] }) } catch { /* skip */ }
  }
  doc.fontSize(9).font('Helvetica-Bold').text(D(t.company.legalName), L, headTop + 48, { width: W / 2 })
  doc.fontSize(18).font('Helvetica-Bold').text('Batch Traceability Report', L, headTop + 8, { width: W, align: 'right' })
  doc.fontSize(8).font('Helvetica').fillColor('#555')
    .text(`Generated ${dt(new Date())}`, L, headTop + 30, { width: W, align: 'right' })
  doc.fillColor('#000')
  doc.y = headTop + 72

  // ── Batch identity ──
  section(doc, 'Batch', L, W)
  row(doc, 'Batch code', D(job.batchCode), 'Short ID', D(job.shortId), L, W)
  row(doc, 'Product', D(job.product), 'Grain variety', D(job.grainVariety), L, W)
  row(doc, 'Quantity', `${D(job.qty)} ${D(job.unit)}`, 'Status', pretty(job.status), L, W)
  row(doc, 'Client', D(job.clientName), 'PO number', D(job.poNumber), L, W)
  row(doc, 'Client SKU', D(job.clientSku), 'Production mode', pretty(job.productionMode), L, W)
  row(doc, 'Mfg date', dt(job.mfgDate), 'Expiry date', dt(job.expiryDate), L, W)
  row(doc, 'MRP', job.mrp != null ? `₹${job.mrp}` : PH, 'Batch code approved', job.batchCodeApproved ? 'Yes' : 'No', L, W)
  row(doc, 'Released by', D(job.batchCodeReleasedBy), 'Released at', dt(job.batchCodeReleasedAt), L, W)

  // ── Grain — source lots (backward leg): the physical raw-grain lots this batch's milling consumed ──
  section(doc, `Grain — Source Lots (${t.grain.lots.length})`, L, W)
  if (t.grain.lots.length === 0) {
    note(doc, `Not individually tracked for this batch — variety "${D(t.grain.variety)}" recorded.`, L, W)
  }
  t.grain.lots.forEach((g: any) => {
    pageBreak(doc)
    doc.fontSize(7.5).font('Helvetica').fillColor('#333')
      .text(`Lot ${D(g.lotId)}  ·  ${D(g.kg)} kg  ·  vendor: ${D(g.vendorName)}  ·  supplier ref: ${D(g.supplierBatchRef)}  ·  received: ${dt(g.receivedAt)}`, L, doc.y, { width: W })
    doc.fillColor('#000')
  })

  // ── Source (white-labeled) — backward leg for outsourced batches ──
  if (t.whiteLabelSource.length) {
    section(doc, `Source — White-labeled (${t.whiteLabelSource.length} lot${t.whiteLabelSource.length === 1 ? '' : 's'})`, L, W)
    note(doc, 'Pre-packed, pre-labelled goods received from a supplier and dispatched as-is — no milling or packing here.', L, W)
    t.whiteLabelSource.forEach(s => {
      pageBreak(doc)
      doc.fontSize(7.5).font('Helvetica').fillColor('#333')
        .text(`Batch ${D(s.batchCode)}  ·  ${D(s.units)} unit(s)  ·  vendor: ${D(s.vendorName)}  ·  received: ${dt(s.receivedAt)}`, L, doc.y, { width: W })
      doc.fillColor('#000')
    })
  }

  // ── Process timeline ──
  section(doc, `Process Timeline (${t.timeline.length} steps)`, L, W)
  if (t.timeline.length === 0) note(doc, 'No steps recorded.', L, W)
  t.timeline.forEach((s: any) => {
    pageBreak(doc)
    doc.fontSize(8).font('Helvetica-Bold').fillColor('#111')
      .text(`${pretty(s.taskType)}  ·  ${pretty(s.status)}`, L, doc.y, { width: W })
    doc.font('Helvetica').fillColor('#333').fontSize(7.5)
    doc.text(`Role: ${D(s.roleRequired)}   By: ${D(s.assignedToName)}   Started: ${dt(s.startedAt)}   Completed: ${dt(s.completedAt)}` +
      (s.durationMinutes != null ? `   (${s.durationMinutes} min)` : ''), { width: W })
    if (s.notes) doc.text(`Notes: ${s.notes}`, { width: W })
    const cd = kvLine(s.completionData)
    if (cd) doc.fillColor('#555').text(cd, { width: W }).fillColor('#000')
    doc.moveDown(0.3)
  })

  // ── Mill conditions ──
  section(doc, `Mill Conditions (${t.millRuns.length} run${t.millRuns.length === 1 ? '' : 's'})`, L, W)
  if (t.millRuns.length === 0) note(doc, 'No mill runs recorded.', L, W)
  t.millRuns.forEach((m: any) => {
    pageBreak(doc)
    doc.fontSize(8).font('Helvetica-Bold').text(`Mill #${D(m.millNumber)}  ·  ${pretty(m.status)}`, L, doc.y, { width: W })
    doc.font('Helvetica').fontSize(7.5).fillColor('#333')
    if (m.setup) doc.text(`Setup: ${kvLine(m.setup)}`, { width: W })
    if (m.trial) doc.text(`Trial: ${kvLine(m.trial)}`, { width: W })
    ;(m.inRunChecks || []).forEach((c: any) => doc.text(`In-run @ ${dt(c.at)}: ${kvLine({ temperature: c.temperature, fineness: c.fineness, remedied: c.remedied, action: c.action, notes: c.notes })}`, { width: W }))
    if (m.postClean) doc.text(`Post-clean: ${kvLine(m.postClean)}`, { width: W })
    doc.fillColor('#000').moveDown(0.3)
  })

  // ── Sub-lots ──
  section(doc, `Sub-lots (${t.subLots.length})`, L, W)
  if (t.subLots.length === 0) note(doc, 'No sub-lots recorded.', L, W)
  t.subLots.forEach((s: any) => {
    pageBreak(doc)
    doc.fontSize(7.5).font('Helvetica').fillColor('#333')
      .text(`#${D(s.index)}  ·  ${s.kg != null ? `${D(s.kg)} kg` : `${D(s.drumCount)} drum(s)`}  ·  quality: ${D(s.quality)}  ·  ${pretty(s.status)}${s.notes ? `  ·  ${s.notes}` : ''}`, L, doc.y, { width: W })
    doc.fillColor('#000')
  })

  // ── Packing materials ──
  section(doc, `Packing Materials Used (${t.materialUsage.length})`, L, W)
  if (t.materialUsage.length === 0) note(doc, 'No packing-material movements recorded against this batch.', L, W)
  t.materialUsage.forEach((u: any) => {
    pageBreak(doc)
    const mat = u.materialId
    doc.fontSize(7.5).font('Helvetica').fillColor('#333')
      .text(`${D(mat?.name)}${mat?.size ? ` (${mat.size})` : ''}  ·  ${u.delta} ${D(mat?.unit)}  ·  ${pretty(u.reason)}  ·  ${dt(u.createdAt)}${u.note ? `  ·  ${u.note}` : ''}`, L, doc.y, { width: W })
    doc.fillColor('#000')
  })

  // ── Flags ──
  const flagCount = t.flags.system.length + t.flags.stockVariety.length
  section(doc, `Flags & Alerts (${flagCount})`, L, W)
  if (flagCount === 0) note(doc, 'No flags raised against this batch.', L, W)
  t.flags.system.forEach((f: any) => {
    pageBreak(doc)
    doc.fontSize(7.5).font('Helvetica').fillColor('#333')
      .text(`[${pretty(f.type)} · ${D(f.severity)} · ${pretty(f.status)}] ${D(f.message)}  ·  ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor('#000')
  })
  t.flags.stockVariety.forEach((f: any) => {
    pageBreak(doc)
    doc.fontSize(7.5).font('Helvetica').fillColor('#777')
      .text(`(variety-level) Stock flag — ${D(f.grainVariety)} declared empty by ${D(f.declaredByName)} · ${pretty(f.status)} · ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor('#000')
  })

  // ── Dispatch (forward leg) ──
  section(doc, 'Dispatch (forward leg)', L, W)
  if (!t.dispatch) note(doc, 'Not yet dispatched.', L, W)
  else {
    const x = t.dispatch
    row(doc, 'Challan no', D(x.challanNo), 'Invoice no', D(x.invoiceNo), L, W)
    row(doc, 'Dispatched at', dt(x.dispatchedAt), 'Dispatched by', D(x.dispatchedBy), L, W)
    row(doc, 'Driver', D(x.driverName), 'Driver phone', D(x.driverPhone), L, W)
    row(doc, 'Truck', D(x.truckPlate), 'Receiver phone', D(x.receiverPhone), L, W)
    row(doc, 'Cartons', D(x.cartons), 'Units', D(x.units), L, W)
    row(doc, 'Weight (kg)', D(x.weightKg), 'Status', D(x.status), L, W)
  }

  doc.moveDown(1).fontSize(7).fillColor('#555')
    .text('This is an electronically generated traceability report. v1: grain-lot, structured PSD/moisture, and a sealed snapshot are pending.', L, doc.y, { width: W })

  doc.end()
}

function section(doc: PDFKit.PDFDocument, label: string, x: number, w: number): void {
  if (doc.y > doc.page.height - 80) doc.addPage()
  doc.moveDown(0.4)
  const y = doc.y
  doc.rect(x, y, w, 14).fill('#e5e7eb')
  doc.fillColor('#111').fontSize(8.5).font('Helvetica-Bold').text(label, x + 4, y + 3, { width: w - 8 })
  doc.fillColor('#000').font('Helvetica')
  doc.y = y + 18
}

function row(doc: PDFKit.PDFDocument, k1: string, v1: string, k2: string, v2: string, x: number, w: number): void {
  pageBreak(doc)
  const colW = w / 2
  const y = doc.y
  doc.fontSize(8).font('Helvetica-Bold').text(`${k1}: `, x, y, { width: colW, continued: true })
    .font('Helvetica').text(v1)
  doc.fontSize(8).font('Helvetica-Bold').text(`${k2}: `, x + colW, y, { width: colW, continued: true })
    .font('Helvetica').text(v2)
  doc.y = Math.max(doc.y, y + 12)
}

function note(doc: PDFKit.PDFDocument, text: string, x: number, w: number): void {
  pageBreak(doc)
  doc.fontSize(7.5).font('Helvetica-Oblique').fillColor('#777').text(text, x, doc.y, { width: w })
  doc.fillColor('#000').font('Helvetica')
}

function pageBreak(doc: PDFKit.PDFDocument): void {
  if (doc.y > doc.page.height - 60) doc.addPage()
}
