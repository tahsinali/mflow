import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import ChannelSale from '../models/ChannelSale'
import { ChannelSalesParseError } from '../services/channelSalesParse'
import { ingestChannelSalesCsv } from '../services/channelSalesIngest'
import { getChannelSalesAnalytics, getChannelSalesCoverage } from '../services/channelSalesAnalytics'
import { streamChannelSalesPdf } from '../services/channelSalesPdf'
import ChannelSalesInsight from '../models/ChannelSalesInsight'
import { buildInsightFacts, factSignature, generateInsights } from '../services/channelSalesInsights'

// Sell-through reported BY a sales channel (FirstClub's MTD export, Blinkit's daily portal pull). Channel-level commercial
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

// The same report as a PDF, for the people who read it in mail rather than in the app. Built from
// the identical analytics call, so the printout cannot drift from the screen.
router.get('/pdf', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const city = String(req.query.city ?? '').trim().toUpperCase()
    const scoped = city && city !== 'ALL' ? city : undefined
    const from = dayParam(req.query.from) ?? undefined
    const to = dayParam(req.query.to) ?? undefined
    const a = await getChannelSalesAnalytics(res.locals.orgId, channelOf(req.query.channel), { from, to, city: scoped })
    // The cached note only — generating one here would put an LLM call on a download click.
    const doc = await ChannelSalesInsight.findOne({
      orgId: res.locals.orgId,
      channel: channelOf(req.query.channel),
      scopeKey: scopeKeyOf(from ? String(req.query.from) : '', to ? String(req.query.to) : '', city),
    }).lean() as any
    streamChannelSalesPdf(res, a, { city, channel: channelOf(req.query.channel), insight: doc?.text ?? null })
  } catch (err) {
    console.error('[channel-sales pdf]', err)
    if (!res.headersSent) res.status(500).json({ error: 'pdf_failed' })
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
      inferred: r.inferred,
    })
  } catch (err) {
    // A malformed header is the operator's problem to see (wrong file, changed export) — echo the
    // specific reason. Anything else stays an opaque code with the detail in the server log.
    if (err instanceof ChannelSalesParseError) return res.status(400).json({ error: 'parse_failed', reason: err.message })
    console.error('[channel-sales upload]', err)
    res.status(500).json({ error: 'upload_failed' })
  }
})

// The AI insight for the current filters. Two endpoints on purpose, mirroring the Demand dashboard:
// GET never calls the model (so the page paints instantly and a reload costs nothing), and reports
// whether the cached text still describes the current numbers. POST is the explicit generate.
const scopeKeyOf = (from: string, to: string, city: string) => `${from || '*'}|${to || '*'}|${city || 'ALL'}`

async function factsFor(orgId: string, req: any) {
  const city = String(req.query.city ?? req.body?.city ?? '').trim().toUpperCase()
  const from = dayParam(req.query.from ?? req.body?.from)
  const to = dayParam(req.query.to ?? req.body?.to)
  const channel = channelOf(req.query.channel ?? req.body?.channel)
  const analytics = await getChannelSalesAnalytics(orgId, channel, {
    from: from ?? undefined, to: to ?? undefined,
    city: city && city !== 'ALL' ? city : undefined,
  })
  const q: any = { orgId, channel }
  if (from || to) { q.saleDate = {}; if (from) q.saleDate.$gte = from; if (to) q.saleDate.$lte = to }
  if (city && city !== 'ALL') q.city = city
  const rows = await ChannelSale.find(q).select('saleDate channelSku productName city units gmv').lean() as any[]
  return {
    channel,
    scopeKey: scopeKeyOf(from ? String(req.query.from ?? req.body?.from) : '', to ? String(req.query.to ?? req.body?.to) : '', city),
    facts: buildInsightFacts(analytics, rows, city && city !== 'ALL' ? city : ''),
  }
}

router.get('/insights', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const { channel, scopeKey, facts } = await factsFor(res.locals.orgId, req)
    if (!facts) return res.json({ text: '', generatedAt: null, stale: false, empty: true })
    const doc = await ChannelSalesInsight.findOne({ orgId: res.locals.orgId, channel, scopeKey }).lean() as any
    if (!doc) return res.json({ text: '', generatedAt: null, stale: true, empty: false })
    res.json({
      text: doc.text,
      generatedAt: doc.generatedAt,
      fromModel: !!doc.fromModel,
      // Stale = the numbers moved since this was written. The page says so rather than presenting
      // prose about older data as current.
      stale: doc.factSignature !== factSignature(facts),
      empty: false,
    })
  } catch (err) {
    console.error('[channel-sales insights get]', err)
    res.status(500).json({ error: 'insights_failed' })
  }
})

router.post('/insights', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const { channel, scopeKey, facts } = await factsFor(res.locals.orgId, req)
    if (!facts) return res.status(400).json({ error: 'no_data' })
    const r = await generateInsights(res.locals.orgId, channel, scopeKey, facts)
    res.json({ ...r, stale: false, empty: false })
  } catch (err) {
    console.error('[channel-sales insights post]', err)
    res.status(500).json({ error: 'insights_failed' })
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
    // Same scope as the table the row was clicked from — an audit trail that quietly widened to
    // every city would not add up to the number on screen.
    const city = String(req.query.city ?? '').trim().toUpperCase()
    if (city && city !== 'ALL') q.city = city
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
