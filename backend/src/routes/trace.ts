import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { assembleTrace } from '../services/traceAssembly'
import { streamTracePdf } from '../services/tracePdf'

const router = Router()
const TRACE_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor']
const gate = (res: any) => TRACE_ROLES.some(r => hasRole(res, r))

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
    streamTracePdf(res, trace)
  } catch (err) {
    console.error('[trace pdf]', err)
    if (!res.headersSent) res.status(500).json({ error: 'trace_pdf_failed' })
  }
})

export default router
