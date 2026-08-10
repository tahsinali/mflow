import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { computeMisReport } from '../services/mis'
import { computePnlReport } from '../services/pnl'
import { sanitizeOverrides, setOverrides } from '../services/misOverride'
import { istMonth } from '../services/recurringExpenses'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istMonth(new Date()))
const monthOrNull = (q: unknown): string | null => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : null)

router.get('/mis', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeMisReport(res.locals.orgId, monthOf(req.query.month))
    res.json(report)
  } catch (err) { console.error('[reports.mis]', err); res.status(400).json({ error: 'mis_failed' }) }
})

router.get('/income-statement', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    const report = await computeMisReport(res.locals.orgId, month)
    res.json({ company: report.company, month })
  } catch (err) { console.error('[reports.income]', err); res.status(400).json({ error: 'income_statement_failed' }) }
})

// ── Detailed common-size P&L (the new MIS) ───────────────────────────────────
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

export default router
