import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import ExternalLabTest from '../models/ExternalLabTest'
import { validUntilFrom, VALIDITY_MONTHS } from '../services/externalLabTests'
import { isSafePhotoUrl } from '../services/photos'
import { labTestSweep, labTestSweepAllOrgs } from '../services/labTestSweep'

// Independent lab reports. Upload-only in shape: no verdict or remarks are captured, because these
// tests measure different things from our in-house checks and restating them would editorialise.

const router = Router()
const READ_ROLES = ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor']
const WRITE_ROLES = ['plant_manager', 'quality_manager']
const canRead = (res: any) => READ_ROLES.some(r => hasRole(res, r))
const canWrite = (res: any) => WRITE_ROLES.some(r => hasRole(res, r))

router.get('/', requireAuth, async (_req, res) => {
  if (!canRead(res)) return res.status(403).json({ error: 'forbidden' })
  const rows = await ExternalLabTest.find({ orgId: res.locals.orgId }).sort({ testedAt: -1 }).lean()
  const now = Date.now()
  res.json({
    validityMonths: VALIDITY_MONTHS,
    tests: (rows as any[]).map(r => ({ ...r, expired: new Date(r.validUntil).getTime() < now })),
  })
})

router.post('/', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const lab = String(req.body?.lab ?? '').trim().slice(0, 160)
  const fileUrl = String(req.body?.fileUrl ?? '').trim()
  const testedAtRaw = req.body?.testedAt
  const products = Array.isArray(req.body?.appliesToProducts)
    ? [...new Set(req.body.appliesToProducts.map((p: unknown) => String(p ?? '').trim()).filter(Boolean))] as string[]
    : []

  if (!lab) return res.status(400).json({ error: 'lab_required' })
  // The report IS the record — without the document there is nothing to publish.
  if (!isSafePhotoUrl(fileUrl)) return res.status(400).json({ error: 'report_file_required' })
  const testedAt = testedAtRaw ? new Date(testedAtRaw) : null
  if (!testedAt || isNaN(testedAt.getTime())) return res.status(400).json({ error: 'invalid_test_date' })
  if (testedAt.getTime() > Date.now()) return res.status(400).json({ error: 'test_date_in_future' })
  // A report covering nothing would upload cleanly and then never appear on any trace.
  if (!products.length) return res.status(400).json({ error: 'products_required' })

  const row = await ExternalLabTest.create({
    orgId: res.locals.orgId, lab,
    certificateNo: String(req.body?.certificateNo ?? '').trim().slice(0, 120),
    testedAt, validUntil: validUntilFrom(testedAt),
    grainLotId: String(req.body?.grainLotId ?? '').trim().slice(0, 60),
    appliesToProducts: products,
    fileUrl, fileName: String(req.body?.fileName ?? '').trim().slice(0, 200),
    uploadedBy: res.locals.uid, uploadedByName: res.locals.displayName || '',
  })
  res.json({ ok: true, test: row })
})

router.delete('/:id', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const r = await ExternalLabTest.deleteOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!r.deletedCount) return res.status(404).json({ error: 'not_found' })
  res.json({ ok: true })
})

// Daily lapse check — same two-caller shape as the compliance and QC sweeps:
//   1. Cron (Cloud Scheduler sends x-cron-secret) → every org.
//   2. A manager with a valid token → their own org, on demand.
router.post('/sweep', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await labTestSweepAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!canWrite(res) && !hasRole(res, 'ops_manager')) return res.status(403).json({ error: 'forbidden' })
    res.json(await labTestSweep(res.locals.orgId))
  })
})

export default router
