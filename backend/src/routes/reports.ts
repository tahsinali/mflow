import { Router, Response } from 'express'
import MisAlertDismissal from '../models/MisAlertDismissal'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import { requireAuth, hasMoneyAccess, hasRole } from '../middleware/auth'
import { computePnlReport } from '../services/pnl'
import { buildPnlWorkbook } from '../services/pnlXlsx'
import { sanitizeOverrides, setOverrides, setUnloggedApplied } from '../services/misOverride'
import { computeCashFlowStatement, redactIncome } from '../services/cashFlowStatement'
import { istMonth } from '../services/recurringExpenses'
import { HR_WAGES_ROLES } from '../services/roles'
import { computeSkuProfitReport } from '../services/skuProfit'
import { missingGrnPos } from '../services/missingGrn'
import { resolveRange, istDay } from './demand'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
// Cash Flow Statement only (not MIS/SKU-profit): analyst reads it with income redacted server-side
// (redactIncome) — 2026-08-19, Tahsin's income/expense split.
// The CA's view-only login (auditor) is kept off both Cash Flow Statement and Profit Contribution
// (Shobhit, 2026-11-02) — it reads as accountant everywhere else, so these two refuse it by name.
const canCashFlow = (res: Response) => (money(res) || hasRole(res, 'analyst')) && !res.locals.readOnly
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
    // Revenue includes GST unless the page asks for ex-GST (`gst=excl`): output GST is offset against input credit,
    // so it is money the business keeps.
    const report = await computePnlReport(res.locals.orgId, month, compare, new Date(), { inclGst: req.query.gst !== 'excl' })
    // Pay by person is for the people who may see wages; everyone else on the MIS gets the totals only.
    if (!HR_WAGES_ROLES.some(r => hasRole(res, r))) report.staffPay.rows = []
    res.json(report)
  } catch (err) { console.error('[reports.pnl]', err); res.status(400).json({ error: 'pnl_failed' }) }
})

// MIS callout: POs due to dispatch this month with no GRN on file. Separate call so the P&L itself
// stays fast and unchanged.
router.get('/pnl/missing-grn', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    res.json({ month: monthOf(req.query.month), pos: await missingGrnPos(res.locals.orgId, monthOf(req.query.month)) })
  } catch (err) { console.error('[reports.pnl.missing-grn]', err); res.status(400).json({ error: 'missing_grn_failed' }) }
})

// Dismiss a PO from the no-GRN alarm (dismissed: true), or restore it (false). Shared by everyone who sees MIS.
router.post('/pnl/missing-grn/dismiss', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  if (!poNumber || !clientGstin || typeof req.body?.dismissed !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try {
    const key = { orgId: res.locals.orgId as string, kind: 'missing_grn' as const, poNumber, clientGstin }
    if (req.body.dismissed) {
      const dispatchesAt = await Challan.countDocuments({ orgId: res.locals.orgId, clientGstin, status: { $in: [...DISPATCHED_STATUSES] }, poNumbers: poNumber })
      await MisAlertDismissal.updateOne(key, { $set: { dispatchesAt, dismissedBy: res.locals.uid } }, { upsert: true })
    } else await MisAlertDismissal.deleteOne(key)
    res.json({ ok: true })
  } catch (err) { console.error('[reports.pnl.missing-grn.dismiss]', err); res.status(400).json({ error: 'dismiss_failed' }) }
})

// The MIS for a run of months as a formatted Excel workbook (services/pnlXlsx): a Summary of Combined per month, then a
// sheet per month with every channel. Same engine as the page; `gst=excl` gives ex-GST revenue like the page's toggle.
const MAX_XLSX_MONTHS = 12
router.get('/pnl/xlsx', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const from = monthOrNull(req.query.from), to = monthOrNull(req.query.to)
    if (!from || !to || from > to) return res.status(400).json({ error: 'invalid_range' })
    const months: string[] = []
    for (let [y, m] = from.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= to; m === 12 ? (y++, m = 1) : m++)
      months.push(`${y}-${String(m).padStart(2, '0')}`)
    if (months.length > MAX_XLSX_MONTHS) return res.status(400).json({ error: 'too_many_months' })
    const inclGst = req.query.gst !== 'excl'
    const reports = []
    for (const m of months) reports.push(await computePnlReport(res.locals.orgId, m, null, new Date(), { inclGst }))   // one at a time: each is heavy on Atlas
    const buf = await buildPnlWorkbook(reports, inclGst)
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="MIS ${from === to ? from : `${from} to ${to}`}.xlsx"`)
    res.send(buf)
  } catch (err) { console.error('[reports.pnl.xlsx]', err); res.status(400).json({ error: 'pnl_xlsx_failed' }) }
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

// Pull the month's unlogged bank spend into (or back out of) the MIS cost lines. Opt-in per month —
// see the unlogged-expense block in services/pnl.ts for how the adjustment is derived.
router.put('/pnl/unlogged', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOrNull(req.body?.month)
    if (!month) return res.status(400).json({ error: 'invalid_month' })
    if (typeof req.body?.applied !== 'boolean') return res.status(400).json({ error: 'invalid_applied' })
    await setUnloggedApplied(res.locals.orgId, month, req.body.applied, res.locals.uid)
    res.json({ ok: true, applied: req.body.applied })
  } catch (err) { console.error('[reports.pnl.unlogged]', err); res.status(400).json({ error: 'pnl_unlogged_failed' }) }
})

// ── Cash Flow Statement (direct method, bank-authoritative) ──────────────────
router.get('/cash-flow', requireAuth, async (req, res) => {
  if (!canCashFlow(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeCashFlowStatement(res.locals.orgId, monthOf(req.query.month))
    res.json(money(res) ? report : redactIncome(report)) // month is set on the report by the wrapper
  } catch (err) { console.error('[reports.cashflow]', err); res.status(400).json({ error: 'cash_flow_failed' }) }
})

// ── SKU profit opportunity (ordered or dispatched basis, per-SKU ranked) ─────
router.get('/sku-profit', requireAuth, async (req, res) => {
  if (!money(res) || res.locals.readOnly) return res.status(403).json({ error: 'forbidden' })
  try {
    const { range, from, to } = resolveRange(String(req.query.range ?? 'last7'), req.query.from, req.query.to, new Date())
    // One GSTIN or a comma-separated list (the page's multi-select client filter).
    const clientGstin = typeof req.query.clientGstin === 'string' ? req.query.clientGstin.split(',').map(s => s.trim()).filter(Boolean) : []
    const basisParam = req.query.basis ?? 'ordered'   // the page always sends one and defaults to dispatched
    if (basisParam !== 'ordered' && basisParam !== 'dispatched') return res.status(400).json({ error: 'invalid_basis' })
    const report = await computeSkuProfitReport(res.locals.orgId, from, to, clientGstin, basisParam)
    res.json({ range, from: istDay(from), to: istDay(new Date(to.getTime() - 864e5)), ...report })
  } catch (err) { console.error('[reports.sku-profit]', err); res.status(400).json({ error: 'sku_profit_failed' }) }
})

export default router
