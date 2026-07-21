import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
import { istStartOfToday } from './compliance'
import { resolveRoleRecipients, sendResendEmail, esc } from './email'

// Incoming-goods QC escalation. A received lot lands `quarantined` (no on-hand) and stays blocked until
// the quality manager records the inspection and releases it. This sweep makes an uninspected lot
// *loud* instead of silently blocking production:
//   • Tier 1 (nudge)   — a lot waiting > NUDGE_HOURS the SAME day raises a warning alarm to the QM.
//   • Tier 2 (escalate)— a lot STILL quarantined the next morning (received on a prior IST day) becomes
//                        a critical alarm to the managers AND emails them (once per lot per day).
// Flags auto-resolve the moment a lot leaves quarantine (released or rejected). Idempotent: safe to run
// hourly — the same condition keeps updating ONE flag, and the email fires at most once per lot per day.

export const NUDGE_HOURS = 3
const FLAG_TYPE = 'grain_inspection_pending'
const MANAGER_ROLES = ['plant_manager', 'ops_manager']

export interface GrainInspectionSweepResult {
  orgId: string
  day: string
  pending: number      // quarantined lots that have crossed at least the nudge threshold
  escalated: number    // of those, how many are Tier 2 (overdue past the day boundary)
  emailed: number      // lots newly emailed to managers this run
  flagged: boolean
}

interface PendingLot {
  lotId: string; materialName: string; category: string; vendorName: string | null
  receivedAt: Date; qtyReceived: number; hoursWaiting: number; tier2: boolean; dayLabel: string
}

const dayString = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)

// One flag per (orgId, type, lotId). Update the SAME flag in place while the condition persists so a lot
// blocked for days doesn't spawn a fresh alarm every hour. A resolved match (lot was released then the
// same lotId somehow re-quarantined) mints a new flag. `escalatedDay` is preserved across updates — it's
// the per-lot email dedup key. Returns the resolved doc so the caller can decide whether to email.
async function upsertLotFlag(opts: {
  orgId: string; lotId: string; day: string
  severity: 'warning' | 'critical'; audience: string[]; message: string; payload: Record<string, unknown>
}) {
  const existing = await SystemFlag.findOne({ orgId: opts.orgId, type: FLAG_TYPE, 'payload.key': opts.lotId })
  if (existing && (existing.get('status') === 'open' || existing.get('status') === 'acknowledged')) {
    const prev = (existing.get('payload') as any) ?? {}
    const payload = { ...opts.payload, key: opts.lotId, day: opts.day, firstSeenDay: prev.firstSeenDay ?? opts.day, escalatedDay: prev.escalatedDay ?? null }
    existing.set({ message: opts.message, severity: opts.severity, audience: opts.audience, status: existing.get('status'), payload })
    await existing.save()
    return existing
  }
  const payload = { ...opts.payload, key: opts.lotId, day: opts.day, firstSeenDay: opts.day, escalatedDay: null }
  return emitFlag({ orgId: opts.orgId, type: FLAG_TYPE, source: 'grain_inspection', severity: opts.severity, audience: opts.audience, message: opts.message, payload })
}

// Resolve alarms for lots no longer quarantined (released/rejected) or no longer past threshold. Scoped
// to this sweep's own flag type + org, so it never touches other signals. Mirrors complianceSweep.
async function resolveClearedFlags(orgId: string, liveLotIds: Set<string>, now: Date): Promise<void> {
  await SystemFlag.updateMany(
    { orgId, source: 'grain_inspection', type: FLAG_TYPE, status: { $in: ['open', 'acknowledged'] }, 'payload.key': { $exists: true, $nin: [...liveLotIds] } },
    { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } },
  )
}

export async function grainInspectionSweep(orgId: string, now = new Date()): Promise<GrainInspectionSweepResult> {
  const start = istStartOfToday(now)
  const day = dayString(start)

  const lots = await GrainLot.find({ orgId, status: 'quarantined' })
    .populate('vendorId', 'name').lean() as any[]
  const matIds = [...new Set(lots.map(l => String(l.rawMaterialId)))]
  const mats = await RawMaterial.find({ _id: { $in: matIds } }).select('name category').lean() as any[]
  const matById = new Map(mats.map(m => [String(m._id), m]))

  // Classify each quarantined lot. Anything past the nudge threshold (same day) or the day boundary
  // (Tier 2) is "pending"; a lot received minutes ago is not yet an alarm, just a queue entry.
  const pending: PendingLot[] = []
  for (const l of lots) {
    const receivedAt = l.receivedAt ? new Date(l.receivedAt) : new Date(l.createdAt)
    const hoursWaiting = (now.getTime() - receivedAt.getTime()) / 3600_000
    const tier2 = receivedAt < start                       // received on a prior IST day → overdue
    if (!tier2 && hoursWaiting < NUDGE_HOURS) continue      // too fresh to nag
    const m = matById.get(String(l.rawMaterialId))
    pending.push({
      lotId: l.lotId, materialName: m?.name ?? '—', category: m?.category ?? 'other',
      vendorName: (l.vendorId as any)?.name ?? null, receivedAt, qtyReceived: l.qtyReceived ?? 0,
      hoursWaiting, tier2, dayLabel: dayString(receivedAt),
    })
  }

  // Raise / update one alarm per pending lot. Tier 2 lots that haven't been emailed today are collected
  // for a single batched manager email (less noise than one mail per lot).
  const toEmail: PendingLot[] = []
  for (const p of pending) {
    const waited = p.tier2 ? `since ${p.dayLabel}` : `${Math.floor(p.hoursWaiting)}h`
    const message = p.tier2
      ? `Incoming-goods inspection overdue: lot ${p.lotId} (${p.materialName}${p.vendorName ? `, ${p.vendorName}` : ''}) has been quarantined ${waited} — blocking production until the quality manager inspects and releases it.`
      : `Lot ${p.lotId} (${p.materialName}${p.vendorName ? `, ${p.vendorName}` : ''}) is awaiting incoming-goods inspection (${waited}).`
    const flag = await upsertLotFlag({
      orgId, lotId: p.lotId, day,
      severity: p.tier2 ? 'critical' : 'warning',
      audience: p.tier2 ? ['quality_manager', 'plant_manager', 'ops_manager'] : ['quality_manager'],
      message,
      payload: { lotId: p.lotId, materialName: p.materialName, category: p.category, tier: p.tier2 ? 2 : 1 },
    })
    if (p.tier2 && (flag.get('payload') as any)?.escalatedDay !== day) toEmail.push(p)
  }

  // Batched Tier-2 email to the managers (resolved from their per-user notify addresses). Best-effort:
  // only mark lots emailed once the send actually goes out, so a transient failure retries next run.
  let emailed = 0
  if (toEmail.length) {
    const to = await resolveRoleRecipients(orgId, MANAGER_ROLES)
    if (to.length) {
      const org = await Organization.findOne({ slug: orgId }).select('name').lean() as any
      const rows = toEmail.map(p =>
        `<tr><td style="padding:4px 10px">${esc(p.lotId)}</td><td style="padding:4px 10px">${esc(p.materialName)}</td><td style="padding:4px 10px">${esc(p.vendorName ?? '—')}</td><td style="padding:4px 10px">${esc(p.dayLabel)}</td></tr>`).join('')
      const html = `<p>${toEmail.length} received lot(s) at <b>${esc(org?.name ?? orgId)}</b> are still in quarantine, awaiting the quality manager's incoming-goods inspection. Until inspected, this stock is blocked from production.</p>`
        + `<table style="border-collapse:collapse;font-size:14px"><tr><th style="text-align:left;padding:4px 10px">Lot</th><th style="text-align:left;padding:4px 10px">Material</th><th style="text-align:left;padding:4px 10px">Vendor</th><th style="text-align:left;padding:4px 10px">Received</th></tr>${rows}</table>`
      const text = `${toEmail.length} lot(s) awaiting incoming-goods inspection:\n`
        + toEmail.map(p => `- ${p.lotId} ${p.materialName} (${p.vendorName ?? '—'}) received ${p.dayLabel}`).join('\n')
      const sent = await sendResendEmail(to, `Incoming-goods inspection overdue — ${toEmail.length} lot(s)`, html, text)
      if (sent) {
        emailed = toEmail.length
        const ids = toEmail.map(p => p.lotId)
        await SystemFlag.updateMany(
          { orgId, type: FLAG_TYPE, 'payload.key': { $in: ids } },
          { $set: { 'payload.escalatedDay': day } },
        )
      }
    }
  }

  await resolveClearedFlags(orgId, new Set(pending.map(p => p.lotId)), now)

  const escalated = pending.filter(p => p.tier2).length
  return { orgId, day, pending: pending.length, escalated, emailed, flagged: pending.length > 0 }
}

// Cron entry point: sweep every org.
export async function grainInspectionSweepAllOrgs(now = new Date()): Promise<GrainInspectionSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: GrainInspectionSweepResult[] = []
  for (const o of orgs) out.push(await grainInspectionSweep((o as any).slug, now))
  return out
}
