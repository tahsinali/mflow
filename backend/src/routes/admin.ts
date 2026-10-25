import { Router } from 'express'
import Organization from '../models/Organization'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { seedDemo, DEMO_ORG } from '../demo/seedDemo'
import { DEFAULT_EXPENSE_CATEGORIES } from './reimbursements'
import { MIS_LINE_KEYS } from '../services/pnlLines'
import { holidayDates } from '../services/attendanceCalendar'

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
    // Read-only here now: the holiday calendar is edited on the HR tab (routes/holidays.ts), which
    // is the single editor. Still SHIPPED because this endpoint's consumers use it to compute
    // working days on screen; dates only — the names live with the editor.
    holidays: [...holidayDates(s)],
    stockHorizonDays: s?.stockHorizonDays ?? 3,
    runHorizonDays: s?.runHorizonDays ?? 3,
    expiryWarnDays: s?.expiryWarnDays ?? 14,
    millingVarianceThresholdPct: s?.millingVarianceThresholdPct ?? 10,
    poNotifyEmails: s?.poNotifyEmails ?? [],
    financeNotifyEmails: s?.financeNotifyEmails ?? [],
    payableAlertEmails: s?.payableAlertEmails ?? [],
    accountingEmail: s?.accountingEmail ?? '',
    expenseCategories: (s?.expenseCategories?.length ? s.expenseCategories : DEFAULT_EXPENSE_CATEGORIES),
    incomeCategories: (s?.incomeCategories ?? []),
    bankAccounts: (s?.bankAccounts ?? []),
    defaultReceivableTermsDays: s?.defaultReceivableTermsDays ?? 0,
    defaultPayableTermsDays: s?.defaultPayableTermsDays ?? 0,
    inboundGrn: {
      enabled: s?.inboundGrn?.enabled ?? false,
      address: s?.inboundGrn?.address ?? '',
      allowedSenders: s?.inboundGrn?.allowedSenders ?? [],
      xlsxSenders: s?.inboundGrn?.xlsxSenders ?? [],
    },
    inboundDebitNote: {
      enabled: s?.inboundDebitNote?.enabled ?? false,
      address: s?.inboundDebitNote?.address ?? '',
      allowedSenders: s?.inboundDebitNote?.allowedSenders ?? [],
    },
    inboundPayment: { enabled: s?.inboundPayment?.enabled ?? false },
    inboundPo: {
      enabled: s?.inboundPo?.enabled ?? false,
      address: s?.inboundPo?.address ?? '',
      allowedSenders: s?.inboundPo?.allowedSenders ?? [],
      bufferMinutes: s?.inboundPo?.bufferMinutes ?? 60,
    },
    attendance: {
      enabled: s?.attendance?.enabled ?? false,
      lat: s?.attendance?.lat ?? null,
      lng: s?.attendance?.lng ?? null,
      radiusM: s?.attendance?.radiusM ?? 200,
      minAccuracyM: s?.attendance?.minAccuracyM ?? 500,
      shiftStartMinutes: s?.attendance?.shiftStartMinutes ?? 540,
      shiftEndMinutes: s?.attendance?.shiftEndMinutes ?? 1080,
      arrivalGraceMinutes: s?.attendance?.arrivalGraceMinutes ?? 15,
      otThresholdMinutes: s?.attendance?.otThresholdMinutes ?? 30,
      enforceRadius: s?.attendance?.enforceRadius ?? true,
      requireLocation: s?.attendance?.requireLocation ?? true,
      absenceDivisor: s?.attendance?.absenceDivisor ?? 26,
      otMultiplier: s?.attendance?.otMultiplier ?? 1,
    },
  })
})

// A sender allowlist entry is a full address (jo@acme.com) or a whole domain (@acme.com).
const INBOUND_SENDER = /^(@[^\s@]+\.[^\s@]+|[^\s@]+@[^\s@]+\.[^\s@]+)$/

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
  // `holidays` is deliberately NOT writable here any more. The calendar moved to the HR tab
  // (PUT /api/hr/holidays), which is the only editor: it stores names alongside the dates and it
  // refuses an edit that would reprice an already-closed payroll month. Accepting a write here too
  // would let this endpoint overwrite that calendar with a bare date list, silently dropping every
  // name and bypassing the close guard.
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
  if (body.expiryWarnDays !== undefined) {
    const d = Number(body.expiryWarnDays)
    if (!Number.isInteger(d) || d < 1 || d > 365) return res.status(400).json({ error: 'invalid_expiry_warn' })
    set['settings.expiryWarnDays'] = d
  }
  if (body.millingVarianceThresholdPct !== undefined) {
    const p = Number(body.millingVarianceThresholdPct)
    if (!Number.isInteger(p) || p < 1 || p > 100) return res.status(400).json({ error: 'invalid_variance_threshold' })
    set['settings.millingVarianceThresholdPct'] = p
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
  if (body.accountingEmail !== undefined) {
    const e = String(body.accountingEmail ?? '').trim().toLowerCase()
    if (e && !EMAIL.test(e)) return res.status(400).json({ error: 'invalid_emails' })
    set['settings.accountingEmail'] = e
  }
  if (body.expenseCategories !== undefined) {
    if (!Array.isArray(body.expenseCategories) || body.expenseCategories.length > 100) {
      return res.status(400).json({ error: 'invalid_categories' })
    }
    const seen = new Set<string>()
    const COST_TYPES = ['direct', 'overhead', 'excluded']
    const ACTIVITIES = ['operating', 'investing', 'financing']
    const cats: { key: string; label: string; active: boolean; usableFor: string[]; costType: string; misLine: string; isTransfer: boolean; activity: string }[] = []
    for (const c of body.expenseCategories as any[]) {
      const label = String(c?.label ?? '').trim().slice(0, 80)
      if (!label) return res.status(400).json({ error: 'invalid_categories' })
      // Stable key: reuse a provided key, else slugify the label. Keys must be unique within the org.
      const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
      const key = slug(String(c?.key ?? '')) || slug(label)
      if (!key || seen.has(key)) return res.status(400).json({ error: 'invalid_categories' })
      seen.add(key)
      const usableFor = Array.isArray(c?.usableFor)
        ? c.usableFor.filter((u: any) => u === 'expense' || u === 'reimbursement')
        : ['expense']
      const costType = COST_TYPES.includes(c?.costType) ? c.costType : 'overhead'
      // A valid pick (including an explicit 'excluded' — a DELIBERATE "not in P&L") is stored as-is.
      // Anything missing/invalid becomes '' (UNCHOSEN) rather than silently coercing to 'excluded', so
      // a category that was never mapped stays visibly unmapped (flagged in the P&L + admin UI) instead
      // of masquerading as an intentional exclusion. The editor requires a pick before creating one.
      const misLine = MIS_LINE_KEYS.includes(c?.misLine) ? c.misLine : ''
      const isTransfer = c?.isTransfer === true
      // Cash-flow section — invalid/absent coerces to 'operating' (every non-transfer line lands somewhere).
      const activity = ACTIVITIES.includes(c?.activity) ? c.activity : 'operating'
      cats.push({ key, label, active: c?.active !== false, usableFor: usableFor.length ? usableFor : ['expense'], costType, misLine, isTransfer, activity })
    }
    set['settings.expenseCategories'] = cats
  }
  if (body.incomeCategories !== undefined) {
    if (!Array.isArray(body.incomeCategories) || body.incomeCategories.length > 100) return res.status(400).json({ error: 'invalid_categories' })
    const seenIncome = new Set<string>()
    const INCOME_ACTIVITIES = ['operating', 'investing', 'financing']
    const slugIncome = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    const incomeCats: { key: string; label: string; active: boolean; isTransfer: boolean; activity: string }[] = []
    for (const c of body.incomeCategories as any[]) {
      const label = String(c?.label ?? '').trim().slice(0, 80)
      if (!label) return res.status(400).json({ error: 'invalid_categories' })
      const key = slugIncome(String(c?.key ?? '')) || slugIncome(label)
      if (!key || seenIncome.has(key)) return res.status(400).json({ error: 'invalid_categories' })
      seenIncome.add(key)
      const activity = INCOME_ACTIVITIES.includes(c?.activity) ? c.activity : 'operating'
      incomeCats.push({ key, label, active: c?.active !== false, isTransfer: c?.isTransfer === true, activity })
    }
    set['settings.incomeCategories'] = incomeCats
  }
  if (body.bankAccounts !== undefined) {
    if (!Array.isArray(body.bankAccounts) || body.bankAccounts.length > 100) return res.status(400).json({ error: 'invalid_accounts' })
    // Identity is the label; dedupe case-insensitively so the same account can't be declared twice.
    const seenAcct = new Set<string>()
    const accounts: { label: string; active: boolean }[] = []
    for (const a of body.bankAccounts as any[]) {
      const label = String(a?.label ?? '').trim().slice(0, 120)
      if (!label) return res.status(400).json({ error: 'invalid_accounts' })
      const dedupeKey = label.toLowerCase()
      if (seenAcct.has(dedupeKey)) return res.status(400).json({ error: 'invalid_accounts' })
      seenAcct.add(dedupeKey)
      accounts.push({ label, active: a?.active !== false })
    }
    set['settings.bankAccounts'] = accounts
  }
  for (const [key, field] of [['defaultReceivableTermsDays', 'settings.defaultReceivableTermsDays'], ['defaultPayableTermsDays', 'settings.defaultPayableTermsDays']] as const) {
    if (body[key] !== undefined) {
      const d = Number(body[key])
      if (!Number.isInteger(d) || d < 0 || d > 365) return res.status(400).json({ error: 'invalid_terms' })
      set[field] = d
    }
  }
  if (body.inboundGrn !== undefined) {
    const ig = body.inboundGrn ?? {}
    const enabled = ig.enabled === true
    const address = String(ig.address ?? '').trim().toLowerCase()
    if (address && !EMAIL.test(address)) return res.status(400).json({ error: 'invalid_inbound_address' })
    if (enabled && !address) return res.status(400).json({ error: 'inbound_address_required' })   // can't enable without a mailbox
    if (!Array.isArray(ig.allowedSenders) || ig.allowedSenders.length > 50) return res.status(400).json({ error: 'invalid_inbound_senders' })
    const senders = ig.allowedSenders.map((s: unknown) => String(s ?? '').trim().toLowerCase()).filter(Boolean)
    if (senders.some((s: string) => !INBOUND_SENDER.test(s))) return res.status(400).json({ error: 'invalid_inbound_senders' })
    // xlsxSenders: the subset whose GRN comes as an Excel sheet. Must each be a valid sender AND already
    // on the allowlist (an untrusted sender can't be xlsx-parsed) — reject otherwise.
    const rawXlsx = ig.xlsxSenders ?? []
    if (!Array.isArray(rawXlsx) || rawXlsx.length > 50) return res.status(400).json({ error: 'invalid_inbound_senders' })
    const xlsxSenders = rawXlsx.map((s: unknown) => String(s ?? '').trim().toLowerCase()).filter(Boolean)
    if (xlsxSenders.some((s: string) => !INBOUND_SENDER.test(s))) return res.status(400).json({ error: 'invalid_inbound_senders' })
    const allow = new Set(senders)
    if (xlsxSenders.some((s: string) => !allow.has(s))) return res.status(400).json({ error: 'xlsx_sender_not_allowlisted' })
    set['settings.inboundGrn'] = { enabled, address, allowedSenders: Array.from(new Set(senders)), xlsxSenders: Array.from(new Set(xlsxSenders)) }
  }
  if (body.inboundDebitNote !== undefined) {
    const id = body.inboundDebitNote ?? {}
    const enabled = id.enabled === true
    // Address is optional: with none, debit notes are claimed off the GRN address by subject alone.
    const address = String(id.address ?? '').trim().toLowerCase()
    if (address && !EMAIL.test(address)) return res.status(400).json({ error: 'invalid_inbound_address' })
    const rawSenders = id.allowedSenders ?? []
    if (!Array.isArray(rawSenders) || rawSenders.length > 50) return res.status(400).json({ error: 'invalid_inbound_senders' })
    const senders = rawSenders.map((s: unknown) => String(s ?? '').trim().toLowerCase()).filter(Boolean)
    if (senders.some((s: string) => !INBOUND_SENDER.test(s))) return res.status(400).json({ error: 'invalid_inbound_senders' })
    set['settings.inboundDebitNote'] = { enabled, address, allowedSenders: Array.from(new Set(senders)) }
  }
  // Payment advices ride the GRN inbox (B2B payments spec D13) — only an on/off switch; the payers are fixed in code.
  if (body.inboundPayment !== undefined) set['settings.inboundPayment'] = { enabled: body.inboundPayment?.enabled === true }
  if (body.inboundPo !== undefined) {
    const ip = body.inboundPo ?? {}
    const enabled = ip.enabled === true
    const address = String(ip.address ?? '').trim().toLowerCase()
    if (address && !EMAIL.test(address)) return res.status(400).json({ error: 'invalid_inbound_address' })
    if (enabled && !address) return res.status(400).json({ error: 'inbound_address_required' })   // can't enable without a mailbox
    if (!Array.isArray(ip.allowedSenders) || ip.allowedSenders.length > 50) return res.status(400).json({ error: 'invalid_inbound_senders' })
    const senders = ip.allowedSenders.map((s: unknown) => String(s ?? '').trim().toLowerCase()).filter(Boolean)
    if (senders.some((s: string) => !INBOUND_SENDER.test(s))) return res.status(400).json({ error: 'invalid_inbound_senders' })
    // Grouping window: clamp to a sane range (5 min … 24 h). Default 60.
    const rawBuffer = ip.bufferMinutes
    const bufferMinutes = rawBuffer === undefined || rawBuffer === null || rawBuffer === '' ? 60 : Number(rawBuffer)
    if (!Number.isInteger(bufferMinutes) || bufferMinutes < 5 || bufferMinutes > 1440) return res.status(400).json({ error: 'invalid_buffer_minutes' })
    set['settings.inboundPo'] = { enabled, address, allowedSenders: Array.from(new Set(senders)), bufferMinutes }
  }
  // Geo-fenced attendance. The fence centre should be the mill ENTRY GATE (where people actually
  // stand to punch), not the building centroid — and never a Maps URL's `@lat,lng`, which is the
  // camera centre and can sit hundreds of metres off the place itself.
  if (body.attendance !== undefined) {
    const a = body.attendance ?? {}
    const enabled = a.enabled === true
    const numOrNull = (v: unknown) => (v === null || v === '' || v === undefined ? null : Number(v))
    const lat = numOrNull(a.lat)
    const lng = numOrNull(a.lng)
    if (lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) return res.status(400).json({ error: 'invalid_fence' })
    if (lng !== null && (!Number.isFinite(lng) || lng < -180 || lng > 180)) return res.status(400).json({ error: 'invalid_fence' })
    // Enabling without a centre would classify every punch 'unknown' and flood the review queue.
    if (enabled && (lat === null || lng === null)) return res.status(400).json({ error: 'fence_required' })
    const bounded = (v: unknown, lo: number, hi: number, dflt: number) => {
      const n = v === undefined || v === null || v === '' ? dflt : Number(v)
      return Number.isFinite(n) && n >= lo && n <= hi ? n : NaN
    }
    const radiusM = bounded(a.radiusM, 20, 5000, 200)
    const minAccuracyM = bounded(a.minAccuracyM, 50, 5000, 500)
    const shiftStartMinutes = bounded(a.shiftStartMinutes, 0, 1439, 540)
    const shiftEndMinutes = bounded(a.shiftEndMinutes, 0, 1439, 1080)
    const arrivalGraceMinutes = bounded(a.arrivalGraceMinutes, 0, 240, 15)
    const otThresholdMinutes = bounded(a.otThresholdMinutes, 0, 240, 30)
    const absenceDivisor = bounded(a.absenceDivisor, 1, 31, 26)
    const otMultiplier = bounded(a.otMultiplier, 0, 5, 1)
    const nums = { radiusM, minAccuracyM, shiftStartMinutes, shiftEndMinutes, arrivalGraceMinutes, otThresholdMinutes, absenceDivisor, otMultiplier }
    if (Object.values(nums).some(n => Number.isNaN(n))) return res.status(400).json({ error: 'invalid_attendance_config' })
    if (shiftStartMinutes === shiftEndMinutes) return res.status(400).json({ error: 'invalid_shift' })
    // Enforcement flags. Absent → keep the safer permissive value rather than silently hardening.
    const enforceRadius = a.enforceRadius === true
    const requireLocation = a.requireLocation === true
    set['settings.attendance'] = { enabled, lat, lng, enforceRadius, requireLocation, ...nums }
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
