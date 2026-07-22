import { Router } from 'express'
import Organization from '../models/Organization'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { seedDemo, DEMO_ORG } from '../demo/seedDemo'

const router = Router()
const requirePlantManager = (res: any) => hasRole(res, 'plant_manager')

// Reset the demo tenant to its scripted baseline (wipe + reseed). Used mid-demo when task
// states have been clicked around. Hard-scoped to millstory-demo by seedDemo/purgeDemo, AND
// only callable from within the demo org — a real-org admin can never trigger it.
router.post('/reset-demo', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  if (res.locals.orgId !== DEMO_ORG) return res.status(403).json({ error: 'demo_org_only' })
  try {
    await seedDemo()
    res.json({ ok: true })
  } catch (err) {
    console.error('[reset-demo]', err)
    res.status(400).json({ error: 'reset_failed' })
  }
})

const DEFAULT_OFFSETS = { milling: 2, sieving: 2, packing: 1, dispatch: 0, inbound: 2 }

router.get('/scheduling-config', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  const s = org?.get('settings') as any
  res.json({
    leadTimeOffsetDays: s?.leadTimeOffsetDays ?? DEFAULT_OFFSETS,
    weeklyOffDays: s?.weeklyOffDays ?? [0],
    holidays: s?.holidays ?? [],
    stockHorizonDays: s?.stockHorizonDays ?? 3,
    runHorizonDays: s?.runHorizonDays ?? 3,
    poNotifyEmails: s?.poNotifyEmails ?? [],
    financeNotifyEmails: s?.financeNotifyEmails ?? [],
    payableAlertEmails: s?.payableAlertEmails ?? [],
    defaultReceivableTermsDays: s?.defaultReceivableTermsDays ?? 0,
    defaultPayableTermsDays: s?.defaultPayableTermsDays ?? 0,
  })
})

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

router.patch('/scheduling-config', requireAuth, async (req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}
  const set: Record<string, unknown> = {}

  if (body.leadTimeOffsetDays) {
    const o = body.leadTimeOffsetDays
    for (const k of ['milling', 'sieving', 'packing', 'dispatch', 'inbound']) {
      const v = Number(o[k])
      if (!Number.isInteger(v) || v < 0 || v > 30) return res.status(400).json({ error: 'invalid_offset' })
    }
    set['settings.leadTimeOffsetDays'] = {
      milling: Number(o.milling), sieving: Number(o.sieving),
      packing: Number(o.packing), dispatch: Number(o.dispatch), inbound: Number(o.inbound),
    }
  }
  if (body.weeklyOffDays) {
    if (!Array.isArray(body.weeklyOffDays) ||
        !body.weeklyOffDays.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      return res.status(400).json({ error: 'invalid_off_days' })
    }
    set['settings.weeklyOffDays'] = body.weeklyOffDays
  }
  if (body.holidays) {
    if (!Array.isArray(body.holidays) || !body.holidays.every((h: unknown) => typeof h === 'string' && ISO_DATE.test(h))) {
      return res.status(400).json({ error: 'invalid_holidays' })
    }
    set['settings.holidays'] = body.holidays
  }
  if (body.stockHorizonDays !== undefined) {
    const h = Number(body.stockHorizonDays)
    if (!Number.isInteger(h) || h < 1 || h > 30) return res.status(400).json({ error: 'invalid_horizon' })
    set['settings.stockHorizonDays'] = h
  }
  if (body.runHorizonDays !== undefined) {
    const h = Number(body.runHorizonDays)
    if (!Number.isInteger(h) || h < 1 || h > 30) return res.status(400).json({ error: 'invalid_run_horizon' })
    set['settings.runHorizonDays'] = h
  }
  if (body.poNotifyEmails !== undefined) {
    if (!Array.isArray(body.poNotifyEmails)) return res.status(400).json({ error: 'invalid_emails' })
    const emails = body.poNotifyEmails.map((e: unknown) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
    if (emails.length > 25 || emails.some((e: string) => !EMAIL.test(e))) return res.status(400).json({ error: 'invalid_emails' })
    set['settings.poNotifyEmails'] = Array.from(new Set(emails))
  }
  if (body.financeNotifyEmails !== undefined) {
    if (!Array.isArray(body.financeNotifyEmails)) return res.status(400).json({ error: 'invalid_emails' })
    const emails = body.financeNotifyEmails.map((e: unknown) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
    if (emails.length > 25 || emails.some((e: string) => !EMAIL.test(e))) return res.status(400).json({ error: 'invalid_emails' })
    set['settings.financeNotifyEmails'] = Array.from(new Set(emails))
  }
  if (body.payableAlertEmails !== undefined) {
    if (!Array.isArray(body.payableAlertEmails)) return res.status(400).json({ error: 'invalid_emails' })
    const emails = body.payableAlertEmails.map((e: unknown) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
    if (emails.length > 25 || emails.some((e: string) => !EMAIL.test(e))) return res.status(400).json({ error: 'invalid_emails' })
    set['settings.payableAlertEmails'] = Array.from(new Set(emails))
  }
  for (const [key, field] of [['defaultReceivableTermsDays', 'settings.defaultReceivableTermsDays'], ['defaultPayableTermsDays', 'settings.defaultPayableTermsDays']] as const) {
    if (body[key] !== undefined) {
      const d = Number(body[key])
      if (!Number.isInteger(d) || d < 0 || d > 365) return res.status(400).json({ error: 'invalid_terms' })
      set[field] = d
    }
  }
  if (Object.keys(set).length === 0) return res.status(400).json({ error: 'nothing_to_update' })

  try {
    await Organization.findOneAndUpdate({ slug: res.locals.orgId }, { $set: set })
    await ConfigAuditLog.create({
      orgId: res.locals.orgId, scope: 'org_settings', param: 'scheduling_config',
      oldValue: '', newValue: JSON.stringify(set), changedBy: res.locals.displayName || res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[scheduling-config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})

export default router
