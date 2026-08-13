import PDFDocument from 'pdfkit'
import { PassThrough } from 'stream'
import type { Response } from 'express'
import type { TraceResult } from './traceAssembly'
import type { PhotoBytes } from './tracePhotos'
import { INSPECTION_PHOTO_TAG_LABELS } from './photos'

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
const PROSE_KEYS = new Set(['sensoryNotes', 'appearance', 'aroma', 'tearability', 'mouthfeel', 'taste'])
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

export const traceFilename = (t: TraceResult): string =>
  `trace-${String(t.job.batchCode || t.job.shortId || 'batch').replace(/[^\w.-]/g, '_')}.pdf`

/**
 * Render the report to a Buffer. Buffering rather than piping is required because independent lab
 * certificates are APPENDED to the finished document (pdfkit cannot embed another PDF) — the customer
 * gets one file, not a link that can expire.
 */
export function renderTracePdf(t: TraceResult, photos: PhotoBytes = new Map()): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const sink = new PassThrough()
    sink.on('data', c => chunks.push(Buffer.from(c)))
    sink.on('end', () => resolve(Buffer.concat(chunks)))
    sink.on('error', reject)
    try { streamTracePdf(sink as unknown as Response, t, photos, false) } catch (e) { reject(e) }
  })
}

export function streamTracePdf(
  res: Response, t: TraceResult, photos: PhotoBytes = new Map(), setHeaders = true,
): void {
  const job = t.job
  const code = job.batchCode || job.shortId || 'batch'
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  if (setHeaders) {
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="trace-${String(code).replace(/[^\w.-]/g, '_')}.pdf"`)
  }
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

  // ── Cross-job flour genealogy (shared-pool draws) ──
  if (t.flourDrawnFrom.length) {
    header(doc, `Flour Sourced From (${t.flourDrawnFrom.length})`, L, W, R)
    note(doc, 'Intermediate flour this batch drew from the shared pool, traced to the jobs that produced it.', L, W)
    t.flourDrawnFrom.forEach(d => {
      ensure(doc, 16)
      bullet(doc, `${D(d.shortId || d.batchCode || d.jobId)} · ${D(d.variety)} · ${D(d.kg)} kg`,
        [d.product, d.clientName, pretty(d.reason)].filter(Boolean).join(' · '), L, W)
    })
  }
  if (t.flourDrawnBy.length) {
    header(doc, `Flour Supplied To (${t.flourDrawnBy.length})`, L, W, R)
    note(doc, "Where this batch's produced flour went — the jobs that later drew it from the shared pool.", L, W)
    t.flourDrawnBy.forEach(d => {
      ensure(doc, 16)
      bullet(doc, `${D(d.shortId || d.batchCode || d.jobId)} · ${D(d.variety)} · ${D(d.kg)} kg`,
        [d.product, d.clientName, pretty(d.reason)].filter(Boolean).join(' · '), L, W)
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

  // ── Flags (split Open / Resolved so an auditor sees what's still outstanding) ──
  const flagCount = t.flags.system.length + t.flags.stockVariety.length
  header(doc, `Flags & Alerts (${flagCount})`, L, W, R)
  if (!flagCount) note(doc, 'No flags raised against this batch.', L, W)
  const isResolved = (f: any) => f.status === 'resolved'
  const sysRow = (f: any) => {
    ensure(doc, 12)
    doc.fontSize(8).font('Helvetica').fillColor('#374151')
      .text(`[${pretty(f.type)} · ${D(f.severity)} · ${pretty(f.status)}] ${D(f.message)} · ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor(INK)
  }
  const stkRow = (f: any) => {
    ensure(doc, 12)
    doc.fontSize(8).font('Helvetica').fillColor(MUTED)
      .text(`(variety-level) ${D(f.grainVariety)} declared empty by ${D(f.declaredByName)} · ${pretty(f.status)} · ${dt(f.createdAt)}`, L, doc.y, { width: W })
    doc.fillColor(INK)
  }
  const sysOpen = t.flags.system.filter((f: any) => !isResolved(f))
  const sysDone = t.flags.system.filter(isResolved)
  const stkOpen = t.flags.stockVariety.filter((f: any) => !isResolved(f))
  const stkDone = t.flags.stockVariety.filter(isResolved)
  if (sysOpen.length + stkOpen.length) {
    flagGroup(doc, `Open (${sysOpen.length + stkOpen.length})`, L, W)
    sysOpen.forEach(sysRow); stkOpen.forEach(stkRow)
  }
  if (sysDone.length + stkDone.length) {
    flagGroup(doc, `Resolved (${sysDone.length + stkDone.length})`, L, W)
    sysDone.forEach(sysRow); stkDone.forEach(stkRow)
  }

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
  qcRecordsPage(doc, t, L, W, R, photos)
  millEnvironmentPage(doc, t, L, W, R, photos)
  incidentsPage(doc, t, L, W, R, photos)
  externalLabPage(doc, t, L, W, R)

  doc.moveDown(1).fontSize(7).font('Helvetica-Oblique').fillColor(MUTED)
    .text('Electronically generated traceability report — reflects the recorded chain of custody and quality checks for this batch.', L, doc.y, { width: W })
  doc.fillColor(INK)

  doc.end()
}

// ── Quality Control Records: grain inspection · intermediate-goods QC · quality gate ──
function qcRecordsPage(doc: PDFKit.PDFDocument, t: TraceResult, L: number, W: number, R: number, photos: PhotoBytes): void {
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
    photoGrid(doc, ins.photos ?? [], photos, L, W, `Lot ${D(g.lotId)} — inspection photos`)
  })
  byType(/qm_grain_inspection|qm_incoming_goods_check/).forEach(s => {
    qcStepCard(doc, s, L, W, R)
    photoGrid(doc, stepPhotos(s), photos, L, W)
  })

  // 2) Intermediate goods quality check — qm_flour_moisture_test (the sieving-track moisture gate).
  subHeader(doc, 'Intermediate Goods Quality Check', L, W, R)
  const igqc = byType(/qm_flour_moisture_test/)
  if (!igqc.length) note(doc, 'No intermediate-goods quality check recorded for this batch.', L, W)
  igqc.forEach(s => qcStepCard(doc, s, L, W, R))

  // 3) Quality gate — the final QC gate + metal detection CCP.
  subHeader(doc, 'Quality Gate', L, W, R)
  const gate = byType(/qm_qc_gate|qm_metal_detection|qm_final/)
  // Phase 2B: new jobs run the release checks + metal-detection CCP INLINE on the terminal Pack card
  // instead of a separate QM gate. Pull that folded record so the CCP stays in the audit trail. A pack
  // card only counts here once it actually carried the QC (new-graph jobs); legacy in-flight pack cards
  // (no folded QC data) are covered by their own qm_qc_gate_2 above.
  const foldedGate = byType(/packer_box_and_carton/)
    .filter(s => s.completionData?.metalDetection != null || s.completionData?.checks != null)
  if (!gate.length && !foldedGate.length) note(doc, 'No quality-gate check recorded for this batch.', L, W)
  gate.forEach(s => qcStepCard(doc, s, L, W, R))
  foldedGate.forEach(s => foldedQcGateCard(doc, s, L, W, R))
}

// Phase 2B folded QC gate: the metal-detection CCP + release checks recorded on the Pack card. Rendered
// as a dedicated card (not qcStepCard) so only the QC fields surface — not the packing quantities that
// share the same completionData. Reads HOLD/RELEASE from completionData.result (a failed gate leaves the
// task `done`, so status alone would misreport it as a pass).
function foldedQcGateCard(doc: PDFKit.PDFDocument, s: any, L: number, W: number, R: number): void {
  const cd = (s.completionData ?? {}) as Record<string, any>
  const md = cd.metalDetection
  const mdText = md === 'pass' ? 'PASS' : md === 'fail' ? 'FAIL' : md === 'not_tested' ? 'NOT TESTED' : '—'
  const held = cd.result === 'fail'
  const passedChecks = cd.checks && typeof cd.checks === 'object'
    ? Object.entries(cd.checks).filter(([, v]) => v).map(([k]) => k)
    : []
  qcCard(doc, {
    title: 'Quality Gate',
    status: held ? { text: 'HOLD', color: RED } : { text: 'RELEASE', color: GREEN },
    lines: [
      `Performed by ${pretty(s.roleRequired)}${s.assignedToName ? ` · ${s.assignedToName}` : ''} (inline at packing)`,
      `${s.completedAt ? `Completed ${dt(s.completedAt)}` : ''}` || PH,
      passedChecks.length ? `Release checks: ${passedChecks.join(', ')}` : 'Release checks: none recorded',
      ...(cd.note ? [`Note: ${cd.note}`] : []),
    ].filter(Boolean),
    readings: [{ label: 'Metal detection (CCP)', value: mdText }],
  }, L, W, R)
}

// ── independent laboratory testing ────────────────────────────────────────────────────────────────
// The certificates themselves are APPENDED after this page (tracePdfMerge). This page is the index:
// which report covers this batch, or — when none does — the date of the last one and an invitation to
// the customer to chase us for a fresh one. No verdict or summary is printed: external labs measure
// different things from our in-house checks, and paraphrasing them would editorialise their findings.
function externalLabPage(doc: PDFKit.PDFDocument, t: TraceResult, L: number, W: number, R: number): void {
  const lab = t.externalLab
  if (!lab) return
  if (doc.y > doc.page.margins.top + 60) doc.addPage()
  doc.roundedRect(L, doc.y, W, 26, 4).fill(TEAL)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(13)
    .text('Independent Laboratory Testing', L + 10, doc.y + 7, { width: W - 20 })
  doc.fillColor(INK).font('Helvetica')
  doc.y += 34

  if (lab.covering.length) {
    note(doc, 'The full report(s) from the laboratory are attached after this page, exactly as issued.', L, W)
    lab.covering.forEach(r => {
      qcCard(doc, {
        title: r.lab,
        status: { text: 'ATTACHED', color: GREEN },
        lines: [
          `Tested ${dt(r.testedAt)} · valid to ${dt(r.validUntil)}`,
          ...(r.certificateNo ? [`Certificate ${r.certificateNo}`] : []),
        ],
        readings: [],
      }, L, W, R)
    })
    return
  }

  // Lapsed — say so plainly, and tell the reader how to hold us to it.
  doc.font('Helvetica').fontSize(9).fillColor(INK)
  if (lab.lapsed) {
    doc.text(`Last external test on ${dt(lab.lapsed.testedAt)} by ${lab.lapsed.lab} — past MillStory's standard.`,
      L, doc.y, { width: W })
  } else {
    doc.text('No independent laboratory test has been recorded for this product.', L, doc.y, { width: W })
  }
  doc.y += 4
  doc.fontSize(9).fillColor(AMBER)
    .text(`Please write to ${lab.contactEmail} and demand a report.`, L, doc.y, { width: W })
  doc.fillColor(INK)
  doc.y += 16
}

// ── mill environment ──────────────────────────────────────────────────────────────────────────────
// The state of the mill while the batch was produced: every compliance log inside the production
// window (uncapped — completeness beats brevity for an auditor), plus the most recent log of each
// type BEFORE the window, so a weekly activity reads "last done 6 days before production started"
// rather than leaving the section empty.
const COMPLIANCE_HEADINGS: Record<string, string> = {
  maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest Control',
}

function millEnvironmentPage(
  doc: PDFKit.PDFDocument, t: TraceResult, L: number, W: number, R: number, photos: PhotoBytes,
): void {
  const env = t.millEnvironment
  if (doc.y > doc.page.margins.top + 60) doc.addPage()
  doc.roundedRect(L, doc.y, W, 26, 4).fill(TEAL)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(13)
    .text('Mill Environment During Production', L + 10, doc.y + 7, { width: W - 20 })
  doc.fillColor(INK).font('Helvetica')
  doc.y += 34

  if (!env.window) {
    note(doc, 'Production window not available — this job has no started tasks.', L, W)
    return
  }
  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
  doc.text(`Production window: ${dt(env.window.from)} → ${dt(env.window.to)}  (first task started → last task completed)`,
    L, doc.y, { width: W })
  doc.fillColor(INK)
  doc.y += 14

  for (const type of ['maintenance', 'hygiene', 'pest'] as const) {
    const during = env.inWindow.filter(e => e.type === type)
    const before = env.prior.filter(e => e.type === type)
    if (!during.length && !before.length) continue

    subHeader(doc, COMPLIANCE_HEADINGS[type], L, W, R)
    before.forEach(e => complianceCard(doc, e, true, L, W, R, photos))
    during.forEach(e => complianceCard(doc, e, false, L, W, R, photos))
  }

  if (!env.inWindow.length && !env.prior.length) {
    note(doc, 'No compliance activity recorded in or before this production window.', L, W)
  }
}

function complianceCard(
  doc: PDFKit.PDFDocument, e: any, isPrior: boolean, L: number, W: number, R: number, photos: PhotoBytes,
): void {
  const who = e.performedByName || e.externalPerformer || null
  const when = isPrior
    ? `Prior to production — ${dt(e.performedAt)}, ${e.gapLabel ?? `${e.daysBeforeWindow} days`} before production started`
    : dt(e.performedAt)
  qcCard(doc, {
    title: e.target || COMPLIANCE_HEADINGS[e.type] || pretty(e.type),
    status: e.result === 'fail' ? { text: 'FAIL', color: RED } : { text: 'PASS', color: GREEN },
    lines: [
      when,
      ...(who ? [`By ${who}`] : []),
      ...(e.notes ? [e.notes] : []),
    ],
    readings: [],
  }, L, W, R)
  photoGrid(doc, e.photos.map((p: { url: string }) => ({ url: p.url, tag: 'other' })), photos, L, W,
    isPrior ? 'Photos (prior to production)' : 'Photos', false)
}

// ── facility incidents ──────────────────────────────────────────────────────────────────────────
// Reactive tickets (broken machine, spill, pest sighting) overlapping the production window, plus a
// 24h look-back for issues that led into the run. Sibling of the mill-environment page: that reports
// scheduled upkeep, this reports the unplanned. Money is deliberately absent (plant_manager-only).
const INCIDENT_TYPE_HEADINGS: Record<string, string> = {
  maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest',
}
const INCIDENT_STATUS_LABEL: Record<string, string> = {
  reported: 'REPORTED', assigned: 'ASSIGNED', awaiting_review: 'AWAITING REVIEW',
  rework: 'REWORK', approved: 'RESOLVED', rejected: 'REJECTED', dismissed: 'DISMISSED',
}
const incidentStatusColor = (s: string): string =>
  s === 'approved' ? GREEN : s === 'rejected' ? RED : s === 'dismissed' ? MUTED : BLUE

function incidentsPage(
  doc: PDFKit.PDFDocument, t: TraceResult, L: number, W: number, R: number, photos: PhotoBytes,
): void {
  const inc = t.incidents
  if (!inc) return
  if (doc.y > doc.page.margins.top + 60) doc.addPage()
  doc.roundedRect(L, doc.y, W, 26, 4).fill(TEAL)
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(13)
    .text('Facility Incidents Around Production', L + 10, doc.y + 7, { width: W - 20 })
  doc.fillColor(INK).font('Helvetica')
  doc.y += 34

  if (!inc.window) {
    note(doc, 'Production window not available — this job has no started tasks.', L, W)
    return
  }
  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
  doc.text(`Production window: ${dt(inc.window.from)} → ${dt(inc.window.to)}  (incidents within, plus up to 24h before)`,
    L, doc.y, { width: W })
  doc.fillColor(INK)
  doc.y += 14

  if (!inc.during.length && !inc.prior.length) {
    note(doc, 'No facility incidents recorded in or just before this production window.', L, W)
    return
  }
  inc.prior.forEach(e => incidentCard(doc, e, L, W, R, photos))
  inc.during.forEach(e => incidentCard(doc, e, L, W, R, photos))
}

function incidentCard(
  doc: PDFKit.PDFDocument, e: any, L: number, W: number, R: number, photos: PhotoBytes,
): void {
  const heading = INCIDENT_TYPE_HEADINGS[e.type] ?? pretty(e.type)
  const title = e.location ? `${heading} — ${e.location}` : heading
  const when = e.prior
    ? `Reported ${dt(e.reportedAt)} — ${e.gapLabel ?? ''} before production started`
    : `Reported ${dt(e.reportedAt)}`
  qcCard(doc, {
    title: e.urgency === 'stop_work' ? `${title}  ·  STOP WORK` : title,
    status: { text: INCIDENT_STATUS_LABEL[e.status] ?? pretty(e.status).toUpperCase(), color: incidentStatusColor(e.status) },
    lines: [
      when,
      ...(e.reportedByName ? [`By ${e.reportedByName}`] : []),
      ...(e.resolvedAt ? [`Closed ${dt(e.resolvedAt)}`] : []),
      ...(e.notes ? [e.notes] : []),
      ...(e.outcomeReason ? [`Outcome: ${e.outcomeReason}`] : []),
    ],
    readings: [],
  }, L, W, R)
  photoGrid(doc, (e.photos ?? []).map((p: { url: string }) => ({ url: p.url, tag: 'other' })), photos, L, W, 'Photos', false)
}

// ── evidence photos ───────────────────────────────────────────────────────────────────────────────
// Embedded contact sheet under a QC card: each thumbnail captioned with the reading it evidences, so
// an auditor reading the PDF offline can see which picture backs which number. Photos whose bytes
// couldn't be fetched (see tracePhotos.ts) are counted in a fallback line rather than silently lost.
// Evidence photos are the point of these sections — printed small they prove nothing. Doubled from
// 92pt on 2026-07-19; if this grows further, revisit the downscale target in tracePhotos.ts (a 300px
// source starts to look soft much beyond this).
const THUMB = 184, THUMB_GAP = 10, CAPTION_H = 11

function photoGrid(
  doc: PDFKit.PDFDocument, list: { url: string; tag: string; dateUnverified?: boolean }[], bytes: PhotoBytes,
  L: number, W: number, label = 'Inspection photos', showCaptions = true,
): void {
  if (!list.length) return
  const available = list.filter(p => bytes.has(p.url))
  const missing = list.length - available.length

  doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED)
  ensure(doc, 14)
  doc.text(`${label} (${list.length})`, L + 8, doc.y, { width: W - 16 })
  doc.y += 12

  const perRow = Math.max(1, Math.floor((W - 16 + THUMB_GAP) / (THUMB + THUMB_GAP)))
  for (let i = 0; i < available.length; i += perRow) {
    const row = available.slice(i, i + perRow)
    ensure(doc, THUMB + CAPTION_H + 6)
    const top = doc.y
    row.forEach((p, j) => {
      const x = L + 8 + j * (THUMB + THUMB_GAP)
      try {
        // `fit` preserves aspect ratio inside the square; a corrupt/undecodable image is skipped
        // rather than aborting the whole report.
        doc.image(bytes.get(p.url)!, x, top, { fit: [THUMB, THUMB], align: 'center', valign: 'center' })
      } catch { /* undecodable — leave the slot blank */ }
      doc.roundedRect(x, top, THUMB, THUMB, 3).lineWidth(0.5).strokeColor(LINE).stroke()
      // Captions name the reading a photo evidences. Suppressed where tags carry no meaning (e.g.
      // compliance photos), so the grid isn't a row of identical "Other" labels.
      if (showCaptions) {
        const caption = `${INSPECTION_PHOTO_TAG_LABELS[p.tag] ?? 'Other'}${p.dateUnverified ? ' · date unverified' : ''}`
        doc.font('Helvetica').fontSize(7).fillColor(p.dateUnverified ? AMBER : MUTED)
          .text(caption, x, top + THUMB + 2, { width: THUMB, align: 'center' })
      }
    })
    doc.y = top + THUMB + (showCaptions ? CAPTION_H : 0) + 6
  }

  if (missing > 0) {
    doc.font('Helvetica-Oblique').fontSize(7.5).fillColor(MUTED)
    ensure(doc, 12)
    doc.text(`${missing} photo(s) could not be retrieved for this report — view them in MFlow.`, L + 8, doc.y, { width: W - 16 })
    doc.y += 10
  }
  doc.font('Helvetica').fillColor(INK)
}

/** Tagged photos recorded on a task form (completionData.inspectionPhotos). */
function stepPhotos(s: any): { url: string; tag: string; dateUnverified?: boolean }[] {
  const raw = s?.completionData?.inspectionPhotos
  if (!Array.isArray(raw)) return []
  return raw
    .map((p: any) => ({
      url: String((typeof p === 'object' && p !== null ? p.url : p) ?? ''), tag: String(p?.tag ?? 'other'),
      ...(p?.dateUnverified === true ? { dateUnverified: true } : {}),
    }))
    .filter((p: { url: string }) => p.url)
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
      ...([['appearance', 'Appearance'], ['aroma', 'Aroma'], ['tearability', 'Tearability'], ['mouthfeel', 'Mouthfeel'], ['taste', 'Taste']] as const)
        .filter(([k]) => s.completionData?.[k])
        .map(([k, label]) => `${label}: ${s.completionData![k]}`),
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
// A small bold subgroup label inside a slate-bar section (e.g. Flags → Open / Resolved).
function flagGroup(doc: PDFKit.PDFDocument, label: string, L: number, W: number): void {
  ensure(doc, 16)
  doc.moveDown(0.2)
  doc.fontSize(8.5).font('Helvetica-Bold').fillColor(SLATE).text(label, L, doc.y, { width: W })
  doc.fillColor(INK).font('Helvetica')
  doc.y += 2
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
