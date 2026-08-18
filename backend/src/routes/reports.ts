import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess, hasRole } from '../middleware/auth'
import { computePnlReport } from '../services/pnl'
import { sanitizeOverrides, setOverrides } from '../services/misOverride'
import { computeCashFlowStatement, redactIncome } from '../services/cashFlowStatement'
import { istMonth } from '../services/recurringExpenses'
import { computeSkuProfitReport } from '../services/skuProfit'
import { resolveRange, istDay } from './demand'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
// Cash Flow Statement only (not MIS/SKU-profit): analyst reads it with income redacted server-side
// (redactIncome) — 2026-08-19, Tahsin's income/expense split.
const canCashFlow = (res: Response) => money(res) || hasRole(res, 'analyst')
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istMonth(new Date()))
const monthOrNull = (q: unknown): string | null => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : null)

// ── Detailed common-size MIS (per-channel P&L waterfall) ─────────────────────
// Kept at /reports/pnl for now (the frontend MIS page calls this endpoint); the
// name is reserved so a future GAAP-aligned P&L can reuse this engine.
router.get('/pnl', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    // `compare` defaults to the prior month (computePnlReport applies that when undefined); an
    // explicit blank/invalid value disables the comparison (bps all 0).
    const compare = 'compare' in req.query ? monthOrNull(req.query.compare) : undefined
    const report = await computePnlReport(res.locals.orgId, month, compare)
    res.json(report)
  } catch (err) { console.error('[reports.pnl]', err); res.status(400).json({ error: 'pnl_failed' }) }
})

router.put('/pnl/overrides', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOrNull(req.body?.month)
    if (!month) return res.status(400).json({ error: 'invalid_month' })
    const clean = sanitizeOverrides(req.body?.overrides)
    await setOverrides(res.locals.orgId, month, clean, res.locals.uid)
    res.json({ ok: true, overrides: clean })
  } catch (err) { console.error('[reports.pnl.overrides]', err); res.status(400).json({ error: 'pnl_overrides_failed' }) }
})

// ── Cash Flow Statement (direct method, bank-authoritative) ──────────────────
router.get('/cash-flow', requireAuth, async (req, res) => {
  if (!canCashFlow(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeCashFlowStatement(res.locals.orgId, monthOf(req.query.month))
    res.json(money(res) ? report : redactIncome(report)) // month is set on the report by the wrapper
  } catch (err) { console.error('[reports.cashflow]', err); res.status(400).json({ error: 'cash_flow_failed' }) }
})

// ── SKU profit opportunity (demand-based, per-SKU ranked) ────────────────────
router.get('/sku-profit', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const { range, from, to } = resolveRange(String(req.query.range ?? 'last7'), req.query.from, req.query.to, new Date())
    const clientGstin = typeof req.query.clientGstin === 'string' && req.query.clientGstin ? req.query.clientGstin : undefined
    const { skus, totals, costGapFlags, costWarnings, clients } = await computeSkuProfitReport(res.locals.orgId, from, to, clientGstin)
    res.json({ range, from: istDay(from), to: istDay(new Date(to.getTime() - 864e5)), skus, totals, costGapFlags, costWarnings, clients })
  } catch (err) { console.error('[reports.sku-profit]', err); res.status(400).json({ error: 'sku_profit_failed' }) }
})

export default router
