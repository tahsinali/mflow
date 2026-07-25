import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import ExternalLabTest from '../models/ExternalLabTest'
import LabReportPolicy from '../models/LabReportPolicy'
import { validUntilFrom, VALIDITY_MONTHS } from '../services/externalLabTests'
import { isSafePhotoUrl, MAX_PHOTOS } from '../services/photos'
import { labTestSweep, labTestSweepAllOrgs } from '../services/labTestSweep'

// Independent lab reports. Upload-only in shape: no verdict or remarks are captured, because these
// tests measure different things from our in-house checks and restating them would editorialise.

const router = Router()

// A report can carry several documents. Accepts the new `files: [{url, name}]` shape and falls back to
// the legacy single `fileUrl`/`fileName`. Only https URLs on our storage host survive, dupes drop, and
// the list is capped to MAX_PHOTOS. The order is preserved so files[0] is the one mirrored to fileUrl.
function parseReportFiles(body: any): { url: string; name: string }[] {
  const raw: unknown[] = Array.isArray(body?.files) && body.files.length
    ? body.files
    : [{ url: body?.fileUrl, name: body?.fileName }]
  const out: { url: string; name: string }[] = []
  const seen = new Set<string>()
  for (const f of raw) {
    const obj = f && typeof f === 'object' ? (f as any) : { url: f }
    const url = String(obj.url ?? '').trim()
    if (!isSafePhotoUrl(url) || seen.has(url)) continue
    seen.add(url)
    out.push({ url, name: String(obj.name ?? '').trim().slice(0, 200) })
    if (out.length >= MAX_PHOTOS) break
  }
  return out
}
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

// ── cadence policy + coverage (drives the NON-BINDING "due for a lab report" list) ──────────────────
// Per-product cadence lives here (deliberately not on product config). The page merges these with its
// full product list: a product with no policy defaults to the DEFAULT_CADENCE-month standard; `null` =
// never. Coverage returns the raw pieces (policies + latest test date per product) and the browser
// computes "due" against its product list — the server never needs the product catalogue.
const DEFAULT_CADENCE = VALIDITY_MONTHS
const CADENCE_OPTIONS = [3, 6, null]

router.get('/coverage', requireAuth, async (_req, res) => {
  if (!canRead(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const [policies, agg] = await Promise.all([
    LabReportPolicy.find({ orgId }).select('productKey cadenceMonths').lean(),
    ExternalLabTest.aggregate([
      { $match: { orgId } },
      { $unwind: '$appliesToProducts' },
      { $group: { _id: '$appliesToProducts', testedAt: { $max: '$testedAt' } } },
    ]),
  ])
  res.json({
    defaultCadence: DEFAULT_CADENCE,
    policies: (policies as any[]).map(p => ({ productKey: p.productKey, cadenceMonths: p.cadenceMonths })),
    lastTested: (agg as any[]).map(a => ({ productKey: a._id, testedAt: a.testedAt })),
  })
})

router.put('/cadence', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const productKey = String(req.body?.productKey ?? '').trim().slice(0, 120)
  if (!productKey) return res.status(400).json({ error: 'product_required' })
  const raw = req.body?.cadenceMonths
  const cadenceMonths = raw === null ? null : Number(raw)
  if (!CADENCE_OPTIONS.includes(cadenceMonths as any)) return res.status(400).json({ error: 'invalid_cadence' })
  await LabReportPolicy.findOneAndUpdate(
    { orgId: res.locals.orgId, productKey },
    { $set: { cadenceMonths, updatedBy: res.locals.uid } },
    { upsert: true, setDefaultsOnInsert: true },
  )
  res.json({ ok: true })
})

router.post('/', requireAuth, async (req, res) => {
  if (!canWrite(res)) return res.status(403).json({ error: 'forbidden' })
  const lab = String(req.body?.lab ?? '').trim().slice(0, 160)
  const files = parseReportFiles(req.body)
  const testedAtRaw = req.body?.testedAt
  const products = Array.isArray(req.body?.appliesToProducts)
    ? [...new Set(req.body.appliesToProducts.map((p: unknown) => String(p ?? '').trim()).filter(Boolean))] as string[]
    : []

  if (!lab) return res.status(400).json({ error: 'lab_required' })
  // The report IS the record — without at least one document there is nothing to publish.
  if (!files.length) return res.status(400).json({ error: 'report_file_required' })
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
    files, fileUrl: files[0].url, fileName: files[0].name,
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
