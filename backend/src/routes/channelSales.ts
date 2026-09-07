import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import ChannelSale from '../models/ChannelSale'
import { ChannelSalesParseError } from '../services/channelSalesParse'
import { ingestChannelSalesCsv } from '../services/channelSalesIngest'
import { getChannelSalesAnalytics, getChannelSalesCoverage } from '../services/channelSalesAnalytics'

// Sell-through reported BY a sales channel (FirstClub's MTD export today). Channel-level commercial
// performance — narrower than the Demand dashboard's manager gate on Tahsin's explicit call
// (2026-09-07): plant_manager ONLY, not ops_manager.
const VIEW_ROLES = ['plant_manager']
const router = Router()

const channelOf = (v: unknown) => {
  const s = String(v ?? 'firstclub').trim().toLowerCase()
  return /^[a-z0-9_-]{1,32}$/.test(s) ? s : 'firstclub'
}

// A YYYY-MM-DD query param → UTC midnight, matching how sale days are stored. Anything else ⇒ null
// (treated as "no bound") rather than an Invalid Date that would silently match nothing.
const dayParam = (v: unknown): Date | null => {
  const s = String(v ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const d = new Date(`${s}T00:00:00.000Z`)
  return Number.isNaN(d.getTime()) ? null : d
}

// What data exists — drives the page's pickers before any heavy query.
router.get('/coverage', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    res.json(await getChannelSalesCoverage(res.locals.orgId, channelOf(req.query.channel)))
  } catch (err) {
    console.error('[channel-sales coverage]', err)
    res.status(500).json({ error: 'coverage_failed' })
  }
})

router.get('/analytics', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const city = String(req.query.city ?? '').trim().toUpperCase()
    res.json(await getChannelSalesAnalytics(res.locals.orgId, channelOf(req.query.channel), {
      from: dayParam(req.query.from) ?? undefined,
      to: dayParam(req.query.to) ?? undefined,
      city: city && city !== 'ALL' ? city : undefined,
    }))
  } catch (err) {
    console.error('[channel-sales analytics]', err)
    res.status(500).json({ error: 'analytics_failed' })
  }
})

// Manual CSV upload — the path used to load the backlog, and the fallback whenever auto-forwarding
// isn't set up. Same ingest service the inbound-email pipeline uses, so there is one commit path.
router.post('/upload', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const csv = typeof req.body?.csv === 'string' ? req.body.csv : ''
  if (!csv.trim()) return res.status(400).json({ error: 'no_file' })
  const label = String(req.body?.filename ?? 'upload').slice(0, 200)
  try {
    const r = await ingestChannelSalesCsv(res.locals.orgId, channelOf(req.body?.channel), csv, label)
    res.json({
      ok: true,
      inserted: r.inserted, updated: r.updated, unchanged: r.unchanged,
      rejected: r.rejected.slice(0, 50), rejectedCount: r.rejected.length,
      restatements: r.restatements.slice(0, 50),
      window: r.window,
    })
  } catch (err) {
    // A malformed header is the operator's problem to see (wrong file, changed export) — echo the
    // specific reason. Anything else stays an opaque code with the detail in the server log.
    if (err instanceof ChannelSalesParseError) return res.status(400).json({ error: 'parse_failed', reason: err.message })
    console.error('[channel-sales upload]', err)
    res.status(500).json({ error: 'upload_failed' })
  }
})

// Raw rows behind a product — the audit trail for any number on the page.
router.get('/rows', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const productName = String(req.query.productName ?? '').trim()
  if (!productName) return res.status(400).json({ error: 'product_required' })
  try {
    const q: any = { orgId: res.locals.orgId, channel: channelOf(req.query.channel), productName }
    const from = dayParam(req.query.from), to = dayParam(req.query.to)
    if (from || to) { q.saleDate = {}; if (from) q.saleDate.$gte = from; if (to) q.saleDate.$lte = to }
    const rows = await ChannelSale.find(q)
      .select('saleDate channelSku city units gmv sourceLabel')
      .sort({ saleDate: 1, city: 1 }).limit(2000).lean()
    res.json({ rows })
  } catch (err) {
    console.error('[channel-sales rows]', err)
    res.status(500).json({ error: 'rows_failed' })
  }
})

export default router
