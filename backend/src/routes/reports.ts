import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { computeMisReport } from '../services/mis'
import { istMonth } from '../services/recurringExpenses'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istMonth(new Date()))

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

export default router
