import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import WorkerWage from '../models/WorkerWage'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)

export async function sumWagePool(orgId: string, month: string): Promise<number> {
  const rows = await WorkerWage.find({ orgId, effectiveMonth: month, active: true }).select('monthlyWage').lean()
  return rows.reduce((s, r: any) => s + (Number(r.monthlyWage) || 0), 0)
}

router.get('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const month = String(req.query.month || '')
    const wages = await WorkerWage.find({ orgId, effectiveMonth: month }).sort({ workerName: 1 }).lean()
    const pool = wages.filter((w: any) => w.active).reduce((s, w: any) => s + (Number(w.monthlyWage) || 0), 0)
    res.json({ wages, pool })
  } catch (err) { console.error('[wages.list]', err); res.status(400).json({ error: 'wages_list_failed' }) }
})

router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const { workerName, monthlyWage, effectiveMonth } = req.body
    if (!workerName || !effectiveMonth || monthlyWage == null) return res.status(400).json({ error: 'wages_invalid' })
    if (typeof effectiveMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(effectiveMonth)) return res.status(400).json({ error: 'wages_invalid' })
    const doc = await WorkerWage.create({
      orgId, workerName: String(workerName), monthlyWage: Number(monthlyWage),
      effectiveMonth: String(effectiveMonth), createdBy: res.locals.uid,
    })
    res.status(201).json(doc)
  } catch (err) { console.error('[wages.create]', err); res.status(400).json({ error: 'wages_create_failed' }) }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const set: Record<string, unknown> = {}
    if (req.body.monthlyWage != null) set.monthlyWage = Number(req.body.monthlyWage)
    if (req.body.active != null) set.active = !!req.body.active
    if (req.body.workerName != null) set.workerName = String(req.body.workerName)
    const doc = await WorkerWage.findOneAndUpdate({ _id: req.params.id, orgId }, { $set: set }, { new: true, runValidators: true })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json(doc)
  } catch (err) { console.error('[wages.patch]', err); res.status(400).json({ error: 'wages_patch_failed' }) }
})

export default router
