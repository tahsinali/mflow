import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import type { TraceResult } from './traceAssembly'

// Render a batch traceability report PDF. Styled to echo the on-screen Trace page (clean carded
// sections, coloured status chips, aligned key/value rows). Same assembled data as the web view, so
// the two can't drift. Ends with a dedicated Quality Control Records page: grain inspection,
// intermediate-goods QC, and the quality gate — each under its own header — for HACCP evidence.

const PH = '—'
const INK = '#111827', MUTED = '#6b7280', LINE = '#e5e7eb', SOFT = '#f3f4f6'
const SLATE = '#1f2937', TEAL = '#0f766e'
const GREEN = '#15803d', RED = '#b91c1c', BLUE = '#1d4ed8', AMBER = '#b45309'

const D = (v: unknown): string => (v === undefined || v === null || v === '') ? PH : String(v)
const dt = (v: unknown): string => {
  if (!v) return PH
  const d = new Date(v as any)
  if (isNaN(d.getTime())) return PH
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const pretty = (s: unknown): string => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
const titleCase = (s: string) => s.replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim()

// ── readings (mirror of the web's readingsFrom): human-readable QC values, internal plumbing hidden ──
const READING_LABELS: Record<string, { label: string; unit?: string }> = {
  moisture: { label: 'Moisture', unit: '%' }, moisturePct: { label: 'Moisture', unit: '%' },
  foreignMatter: { label: 'Foreign matter', unit: '%' }, temperature: { label: 'Temperature', unit: '°C' },
  temp: { label: 'Temperature', unit: '°C' }, fineness: { label: 'Fineness' }, quality: { label: 'Quality' },
  count: { label: 'Count' }, units: { label: 'Units' }, drumCount: { label: 'Drums' },
}
const isInternalKey = (k: string) => /(^_)|(id$)|(uid$)|(by$)|(at$)|photo|url|signature/i.test(k)
const looksLikeObjectId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v)
// Free-text fields printed as their own wrapped line, not crammed into the one-row readings strip.
const PROSE_KEYS = new Set(['sensoryNotes'])
interface Reading { label: string; value: string }
function readingsFrom(data: Record<string, unknown> | undefined | null): Reading[] {
  if (!data) return []
  const out: Reading[] = []
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined || v === '') continue
    if (isInternalKey(k) || looksLikeObjectId(v) || PROSE_KEYS.has(k) || typeof v === 'object') continue
    const meta = READING_LABELS[k]
    out.push({ label: meta?.label ?? titleCase(k), value: typeof v === 'boolean' ? (v ? 'Yes' : 'No') : `${v}${meta?.unit ?? ''}` })
  }
  return out
}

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

  // ── Letterhead ──
  const headTop = doc.y
  if (t.company.logoData) {
    try { doc.image(Buffer.from(t.company.logoData, 'base64'), L, headTop, { fit: [110, 44] }) } catch { /* skip */ }
  }
  doc.fontSize(18).font('Helvetica-Bold').fillColor(INK).text('Batch Traceability Report', L, headTop + 6, { width: W, align: 'right' })
  doc.fontSize(9).font('Helvetica').fillColor(MUTED)
    .text(D(t.company.legalName), L, headTop + 30, { width: W, align: 'right' })
    .text(`Generated ${dt(new Date())}`, L, headTop + 43, { width: W, align: 'right' })
  doc.fillColor(INK)
  doc.y = headTop + 66
  hr(doc, L, R, SLATE, 1.2)
  doc.moveDown(0.4)

  // ── Batch identity ──
  header(doc, 'Batch', L, W, R)
  doc.fontSize(13).font('Helvetica-Bold').fillColor(INK).text(D(job.product), L, doc.y, { width: W })
  doc.fontSize(9).font('Helvetica').fillColor(MUTED)
    .text(`Batch ${D(job.batchCode)}   ·   ${D(job.shortId)}`, L, doc.y + 1, { width: W })
  doc.fillColor(INK).moveDown(0.5)
  twoCol(doc, [
    ['Client', D(job.clientName)], ['PO number', D(job.poNumber)],
    ['Client SKU', D(job.clientSku)], ['Quantity', `${D(job.qty)} ${D(job.unit)}`.trim()],
    ['Grain', D(t.grain.variety)], ['Production mode', pretty(job.productionMode)],
    ['Status', pretty(job.status)], ['Batch approved', job.batchCodeApproved ? 'Yes' : 'No'],
    ['Packed', dt(job.mfgDate)], ['Expiry', dt(job.expiryDate)],
    ['MRP', job.mrp != null ? `INR ${job.mrp}` : PH], ['Released by', D(job.batchCodeReleasedBy)],
  ], L, W)

  // ── Grain / source lots (compact provenance; full inspection is on the QC page) ──
  header(doc, `Grain — Source Lots (${t.grain.lots.length})`, L, W, R)
  if (!t.grain.lots.length) note(doc, `Not individually lot-tracked — variety "${D(t.grain.variety)}" recorded.`, L, W)
  t.grain.lots.forEach(g => {
    ensure(doc, 16)
    bullet(doc, `${D(g.lotId)} · ${D(g.kg)} kg`,
      [g.vendorName, g.receivedAt ? `received ${dt(g.receivedAt)}` : null, g.supplierBatchRef ? `ref ${g.supplierBatchRef}` : null].filter(Boolean).join(' · '), L, W)
  })

  if (t.whiteLabelSource.length) {
    header(doc, `Source — White-labelled (${t.whiteLabelSource.length})`, L, W, R)
    note(doc, 'Pre-packed, pre-labelled goods received and dispatched as-is.', L, W)
    t.whiteLabelSource.forEach(s => {
      ensure(doc, 16)
      bullet(doc, `${D(s.batchCode)} · ${D(s.units)} units`,
        [s.vendorName, s.receivedAt ? `received ${dt(s.receivedAt)}` : null].filter(Boolean).join(' · '), L, W)
    })
  }

  // ── Process timeline ──
  header(doc, `Process Timeline (${t.timeline.length} steps)`, L, W, R)
  if (!t.timeline.length) note(doc, 'No steps recorded.', L, W)
  t.timeline.forEach(s => timelineStep(doc, s, L, W, R))

  // ── Mill conditions ──
  if (t.millRuns.length) {
    header(doc, `Mill Conditions (${t.millRuns.length})`, L, W, R)
    t.millRuns.forEach((m: any) => {
      ensure(doc, 24)
      doc.fontSize(9).font('Helvetica-Bold').fillColor(INK).text(`Mill #${D(m.millNumber)} · ${pretty(m.status)}`, L, doc.y, { width: W })
      doc.font('Helvetica').fontSize(8).fillColor('#374151')
      ;(m.inRunChecks || []).forEach((c: any) =>
        doc.text(`In-run @ ${dt(c.at)} — temp ${D(c.temperature)}°C, ${D(c.fineness)}${c.remedied ? `, ${D(c.action)}` : ''}${c.notes ? ` — ${c.notes}` : ''}`, L + 8, doc.y, { width: W - 8 }))
      if (m.postClean) doc.text(`Post-clean: ${m.postClean.cleaned ? 'done' : 'pending'}${m.postClean.note ? ` — ${m.postClean.note}` : ''}`, L + 8, doc.y, { width: W - 8 })
      doc.fillColor(INK).moveDown(0.3)
    })
  }

  // ── Sub-lots ──
  if (t.subLots.length) {
    header(doc, `Sub-lots (${t.subLots.length})`, L, W, R)
    t.subLots.forEach((s: any) => {
      ensure(doc, 12)
      doc.fontSize(8).font('Helvetica').fillColor('#374151')
        .text(`#${D(s.index)} · ${s.kg != null ? `${D(s.kg)} kg` : `${D(s.drumCount)} drum(s)`} · ${D(s.quality)} · ${pretty(s.status)}${s.notes ? ` · ${s.notes}` : ''}`, L, doc.y, { width: W })
      doc.fillColor(INK)
    })
  }

  // ── Packing materials ──
  header(doc, `Packing Materials Used (${t.materialUsage.length})`, L, W, R)
  if (!t.materialUsage.length) note(doc, 'No packing-material movements recorded.', L, W)
  t.materialUsage.forEach((u: any) => {
    ensure(doc, 12)
    const mat = u.materialId
    doc.fontSize(8).font('Helvetica').fillColor('#374151')
      .text(`${D(mat?.name)}${mat?.size ? ` (${mat.size})` : ''} · ${u.delta} ${D(mat?.unit)} · ${pretty(u.reason)} · ${dt(u.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor(INK)
  })

  // ── Flags ──
  const flagCount = t.flags.system.length + t.flags.stockVariety.length
  header(doc, `Flags & Alerts (${flagCount})`, L, W, R)
  if (!flagCount) note(doc, 'No flags raised against this batch.', L, W)
  t.flags.system.forEach((f: any) => {
    ensure(doc, 12)
    doc.fontSize(8).font('Helvetica').fillColor('#374151')
      .text(`[${pretty(f.type)} · ${D(f.severity)} · ${pretty(f.status)}] ${D(f.message)} · ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor(INK)
  })
  t.flags.stockVariety.forEach((f: any) => {
    ensure(doc, 12)
    doc.fontSize(8).font('Helvetica').fillColor(MUTED)
      .text(`(variety-level) ${D(f.grainVariety)} declared empty by ${D(f.declaredByName)} · ${pretty(f.status)} · ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor(INK)
  })

  // ── Dispatch ──
  header(doc, 'Dispatch', L, W, R)
  if (!t.dispatch) note(doc, 'Not yet dispatched.', L, W)
  else {
    const x = t.dispatch
    twoCol(doc, [
      ['Challan', D(x.challanNo)], ['Invoice', D(x.invoiceNo)],
      ['Dispatched', dt(x.dispatchedAt)], ['By', D(x.dispatchedBy)],
      ['Driver', `${D(x.driverName)} ${x.driverPhone || ''}`.trim()], ['Truck', D(x.truckPlate)],
      ['Cartons', D(x.cartons)], ['Units', D(x.units)],
      ['Weight (kg)', D(x.weightKg)], ['Status', pretty(x.status)],
    ], L, W)
  }

  // ── Quality Control Records (dedicated page) ────────────────────────────────────
  qcRecordsPage(doc, t, L, W, R)

  doc.moveDown(1).fontSize(7).font('Helvetica-Oblique').fillColor(MUTED)
    .text('Electronically generated traceability report — reflects the recorded chain of custody and quality checks for this batch.', L, doc.y, { width: W })
  doc.fillColor(INK)

  doc.end()
}

// ── Quality Control Records: grain inspection · intermediate-goods QC · quality gate ──
function qcRecordsPage(doc: PDFKit.PDFDocument, t: TraceResult, L: number, W: number, R: number): void {
  // Start the QC records on a fresh page — but not if we're already near the top of one (avoids a
  // near-blank page when the previous section just spilled a line over).
  if (doc.y > doc.page.margins.top + 60) doc.addPage()
  // page title
  doc.roundedRect(L, doc.y, W, 26, 4).fill(TEAL)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(13).text('Quality Control Records', L + 10, doc.y + 7, { width: W - 20 })
  doc.fillColor(INK).font('Helvetica')
  doc.y += 34

  const byType = (re: RegExp) => t.timeline.filter((s: any) => re.test(s.taskType))

  // 1) Grain inspection — the incoming-goods inspection recorded on each consumed lot, plus any
  //    qm_grain_inspection / qm_incoming_goods_check step.
  subHeader(doc, 'Grain Inspection Record', L, W, R)
  const grainInspected = t.grain.lots.filter(g => g.inspection && (g.inspection.result || g.inspection.moisture != null))
  if (!grainInspected.length && !byType(/qm_grain_inspection|qm_incoming_goods_check/).length) {
    note(doc, 'No incoming-goods inspection recorded for this batch.', L, W)
  }
  grainInspected.forEach(g => {
    const ins = g.inspection!
    qcCard(doc, {
      title: `Lot ${D(g.lotId)}`,
      status: ins.result === 'pass' ? { text: 'PASS', color: GREEN } : ins.result === 'hold' ? { text: 'REJECTED', color: RED } : null,
      lines: [
        `${D(g.kg)} kg${g.vendorName ? ` · ${g.vendorName}` : ''}${g.supplierBatchRef ? ` · ref ${g.supplierBatchRef}` : ''}`,
        `Received ${dt(g.receivedAt)}${ins.inspectedByName ? ` · inspected by ${ins.inspectedByName}` : ''}${ins.inspectedAt ? ` · ${dt(ins.inspectedAt)}` : ''}`,
      ],
      readings: [
        ...(ins.moisture != null ? [{ label: 'Moisture', value: `${ins.moisture}%` }] : []),
        ...(ins.foreignMatter != null ? [{ label: 'Foreign matter', value: `${ins.foreignMatter}%` }] : []),
      ],
    }, L, W, R)
  })
  byType(/qm_grain_inspection|qm_incoming_goods_check/).forEach(s => qcStepCard(doc, s, L, W, R))

  // 2) Intermediate goods quality check — qm_flour_moisture_test (the sieving-track moisture gate).
  subHeader(doc, 'Intermediate Goods Quality Check', L, W, R)
  const igqc = byType(/qm_flour_moisture_test/)
  if (!igqc.length) note(doc, 'No intermediate-goods quality check recorded for this batch.', L, W)
  igqc.forEach(s => qcStepCard(doc, s, L, W, R))

  // 3) Quality gate — the final QC gate + metal detection CCP.
  subHeader(doc, 'Quality Gate', L, W, R)
  const gate = byType(/qm_qc_gate|qm_metal_detection|qm_final/)
  if (!gate.length) note(doc, 'No quality-gate check recorded for this batch.', L, W)
  gate.forEach(s => qcStepCard(doc, s, L, W, R))
}

// A QC card built from a timeline step (task).
function qcStepCard(doc: PDFKit.PDFDocument, s: any, L: number, W: number, R: number): void {
  const done = s.status === 'done'
  qcCard(doc, {
    title: taskTitle(s.taskType),
    status: done ? { text: 'PASS', color: GREEN } : { text: pretty(s.status).toUpperCase(), color: s.status === 'held' ? RED : BLUE },
    lines: [
      `Performed by ${pretty(s.roleRequired)}${s.assignedToName ? ` · ${s.assignedToName}` : ''}`,
      `${s.startedAt ? `Started ${dt(s.startedAt)}` : ''}${s.completedAt ? `${s.startedAt ? ' · ' : ''}Completed ${dt(s.completedAt)}` : ''}` || PH,
      ...(s.completionData?.sensoryNotes ? [`Sensory notes: ${s.completionData.sensoryNotes}`] : []),
      ...(s.notes ? [`Note: ${s.notes}`] : []),
    ].filter(Boolean),
    readings: readingsFrom(s.completionData),
  }, L, W, R)
}

function taskTitle(taskType: string): string {
  const map: Record<string, string> = {
    qm_grain_inspection: 'Grain Inspection', qm_incoming_goods_check: 'Incoming Goods Check',
    qm_flour_moisture_test: 'Intermediate Goods Quality Check', qm_metal_detection: 'Metal Detection',
    qm_trial_psd_check: 'Trial PSD Check',
  }
  if (map[taskType]) return map[taskType]
  if (/qm_qc_gate/.test(taskType)) return 'Quality Gate'
  return titleCase(taskType)
}

// A carded QC record: bordered light box, bold title, coloured PASS/FAIL chip, detail lines + readings.
function qcCard(doc: PDFKit.PDFDocument, r: {
  title: string; status: { text: string; color: string } | null; lines: string[]; readings: Reading[]
}, L: number, W: number, R: number): void {
  const pad = 8
  const lineH = 11
  const textW = W - pad * 2
  const readingsRows = r.readings.length ? 1 : 0
  // Measure each line at its render font — free-text lines (e.g. sensory notes, up to 400 chars) wrap
  // to several rows, and a fixed lineH per entry would spill the text out of the card border.
  doc.font('Helvetica').fontSize(8)
  const lineHeights = r.lines.map(ln => Math.max(lineH, doc.heightOfString(ln, { width: textW }) + 2))
  const linesH = lineHeights.reduce((a, b) => a + b, 0)
  const bodyH = pad + 13 + linesH + (readingsRows ? 16 : 0) + pad
  ensure(doc, bodyH + 6)
  const top = doc.y
  doc.roundedRect(L, top, W, bodyH, 4).lineWidth(0.6).fillAndStroke('#fff', LINE)
  // title + status chip
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(9.5).text(r.title, L + pad, top + pad, { width: W - pad * 2 - 70 })
  if (r.status) chip(doc, r.status.text, r.status.color, L + W - pad, top + pad - 1)
  let y = top + pad + 14
  doc.font('Helvetica').fontSize(8).fillColor('#374151')
  r.lines.forEach((ln, i) => { doc.text(ln, L + pad, y, { width: textW }); y += lineHeights[i] })
  if (r.readings.length) {
    const txt = r.readings.map(x => `${x.label}: ${x.value}`).join('     ')
    doc.roundedRect(L + pad, y, textW, 13, 3).fill(SOFT)
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(8).text(txt, L + pad + 5, y + 3, { width: textW - 10 })
  }
  doc.fillColor(INK).font('Helvetica')
  doc.y = top + bodyH + 6
}

// ── low-level layout helpers ──
function ensure(doc: PDFKit.PDFDocument, need: number): void {
  if (doc.y + need > doc.page.height - doc.page.margins.bottom) doc.addPage()
}
function hr(doc: PDFKit.PDFDocument, x1: number, x2: number, color = LINE, w = 0.5): void {
  doc.strokeColor(color).lineWidth(w).moveTo(x1, doc.y).lineTo(x2, doc.y).stroke().strokeColor(LINE).lineWidth(1)
}
// Section header: filled slate bar with white uppercase title.
function header(doc: PDFKit.PDFDocument, label: string, L: number, W: number, _R: number): void {
  ensure(doc, 34)
  doc.moveDown(0.5)
  const y = doc.y
  doc.roundedRect(L, y, W, 20, 3).fill(SLATE)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9.5).text(label.toUpperCase(), L + 8, y + 5.5, { width: W - 16 })
  doc.fillColor(INK).font('Helvetica')
  doc.y = y + 26
}
// Sub-header for the QC subsections: teal underline + bold title.
function subHeader(doc: PDFKit.PDFDocument, label: string, L: number, W: number, R: number): void {
  ensure(doc, 30)
  doc.moveDown(0.4)
  doc.fillColor(TEAL).font('Helvetica-Bold').fontSize(11).text(label, L, doc.y, { width: W })
  doc.y += 2
  hr(doc, L, R, TEAL, 1)
  doc.fillColor(INK).font('Helvetica')
  doc.y += 6
}
// Two-column key/value grid.
function twoCol(doc: PDFKit.PDFDocument, pairs: [string, string][], L: number, W: number): void {
  const colW = W / 2
  for (let i = 0; i < pairs.length; i += 2) {
    ensure(doc, 14)
    const y = doc.y
    kvAt(doc, pairs[i][0], pairs[i][1], L, colW - 8, y)
    if (pairs[i + 1]) kvAt(doc, pairs[i + 1][0], pairs[i + 1][1], L + colW, colW - 8, y)
    doc.y = y + 13
  }
}
function kvAt(doc: PDFKit.PDFDocument, k: string, v: string, x: number, w: number, y: number): void {
  doc.fontSize(8.5).font('Helvetica').fillColor(MUTED).text(`${k}  `, x, y, { width: w, continued: true })
    .font('Helvetica-Bold').fillColor(INK).text(v)
  doc.font('Helvetica')
}
function bullet(doc: PDFKit.PDFDocument, main: string, sub: string, L: number, W: number): void {
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor(INK).text(main, L + 4, doc.y, { width: W - 4 })
  if (sub) doc.fontSize(7.5).font('Helvetica').fillColor(MUTED).text(sub, L + 4, doc.y, { width: W - 4 })
  doc.fillColor(INK).font('Helvetica').moveDown(0.2)
}
function note(doc: PDFKit.PDFDocument, text: string, L: number, W: number): void {
  ensure(doc, 14)
  doc.fontSize(8).font('Helvetica-Oblique').fillColor(MUTED).text(text, L, doc.y, { width: W })
  doc.fillColor(INK).font('Helvetica')
}
// A small right-aligned coloured status chip; anchor = right edge x, top y.
function chip(doc: PDFKit.PDFDocument, text: string, color: string, rightX: number, y: number): void {
  doc.font('Helvetica-Bold').fontSize(7.5)
  const w = doc.widthOfString(text) + 12
  const x = rightX - w
  doc.roundedRect(x, y, w, 13, 6.5).fill(color)
  doc.fillColor('#fff').text(text, x + 6, y + 3, { width: w - 12 })
  doc.fillColor(INK).font('Helvetica')
}
// One timeline step (non-QC pages).
function timelineStep(doc: PDFKit.PDFDocument, s: any, L: number, W: number, R: number): void {
  const readings = readingsFrom(s.completionData)
  ensure(doc, 34)
  const top = doc.y
  doc.fontSize(9).font('Helvetica-Bold').fillColor(INK).text(taskTitle(s.taskType), L, top, { width: W - 70 })
  chip(doc, pretty(s.status).toUpperCase(), s.status === 'done' ? GREEN : s.status === 'held' ? RED : BLUE, R, top)
  doc.y = top + 13
  doc.font('Helvetica').fontSize(8).fillColor('#374151')
    .text(`${pretty(s.roleRequired)}${s.assignedToName ? ` · ${s.assignedToName}` : ''}   ${s.completedAt ? `Completed ${dt(s.completedAt)}` : s.startedAt ? `Started ${dt(s.startedAt)}` : ''}${s.durationMinutes != null ? ` · ${s.durationMinutes} min` : ''}`, L, doc.y, { width: W })
  if (readings.length) doc.fillColor(MUTED).text(readings.map(r => `${r.label}: ${r.value}`).join('   ·   '), L, doc.y, { width: W })
  if (s.notes) doc.fillColor(MUTED).text(`Note: ${s.notes}`, L, doc.y, { width: W })
  doc.fillColor(INK)
  doc.moveDown(0.35)
  hr(doc, L, R)
  doc.moveDown(0.25)
}
