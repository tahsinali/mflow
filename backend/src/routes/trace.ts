import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { assembleTrace, listTraceCandidates } from '../services/traceAssembly'
import { renderTracePdf, traceFilename } from '../services/tracePdf'
import { fetchTracePhotos } from '../services/tracePhotos'
import { appendLabReports } from '../services/tracePdfMerge'

const router = Router()
const TRACE_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor']
const gate = (res: any) => TRACE_ROLES.some(r => hasRole(res, r))

// Disambiguation: a short code (SH-2) can name several jobs (codes wrap 1..99 and repeat), so the
// search box resolves candidates first and only traces once a single job is chosen. Registered before
// '/:code' — distinct segment count, but keep it ahead for clarity.
router.get('/candidates/:code', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const candidates = await listTraceCandidates(res.locals.orgId, String(req.params.code))
  res.json(candidates)
})

// On-screen trace: full chronology for a batch (looked up by batchCode or shortId).
router.get('/:code', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  const trace = await assembleTrace(res.locals.orgId, String(req.params.code))
  if (!trace) return res.status(404).json({ error: 'not_found' })
  res.json(trace)
})

// Filed PDF traceability report — same assembled data, rendered for audit.
router.get('/:code/pdf', requireAuth, async (req, res) => {
  if (!gate(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const trace = await assembleTrace(res.locals.orgId, String(req.params.code))
    if (!trace) return res.status(404).json({ error: 'not_found' })
    // Evidence photos are fetched before rendering — pdfkit needs the bytes and the renderer is sync.
    const photos = await fetchTracePhotos(trace)
    // Rendered to a buffer, not piped: the independent lab certificates are appended to the finished
    // document so the customer receives one file rather than a link that can expire.
    const base = await renderTracePdf(trace, photos)
    const merged = await appendLabReports(base, trace.externalLab.covering)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${traceFilename(trace)}"`)
    res.send(merged.bytes)
  } catch (err) {
    console.error('[trace pdf]', err)
    if (!res.headersSent) res.status(500).json({ error: 'trace_pdf_failed' })
  }
})

export default router
