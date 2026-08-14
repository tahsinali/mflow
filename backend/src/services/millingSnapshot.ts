import Organization from '../models/Organization'
import MillingDailySnapshot from '../models/MillingDailySnapshot'
import { computeMillingPlan } from './millingDemand'
import { emitFlag } from './flags'
import { istDayKey } from './coverageDigest'
import { computeVarianceStatus } from './planHistory'

// EOD sweep (Milling Plan History): captures the day's Demand+Stock snapshot per variety (the only way
// History can ever show those two columns for a past day — see MillingDailySnapshot's own comment) and
// checks today's committed Target against Actual Milled, emailing plant_manager/ops_manager on a
// meaningful miss. Two concerns, one sweep, because both need the same computeMillingPlan() read.
// The miss condition itself lives in computeVarianceStatus (planHistory.ts) — shared with the History
// tab's row highlight, so a row painted red/green on screen is exactly what would trigger this email.

export interface MillingSnapshotResult { orgId: string; day: string; varieties: number; flagsRaised: number }

// Atomically claims the right to evaluate variance for this org+day — mirrors
// complianceDigest.ts's claimComplianceDigestDay so a retried/duplicate cron fire can't double-email.
// Snapshot CAPTURE (below) is deliberately NOT gated by this claim: it's idempotent (upsert on the
// unique {orgId,day,variety} index), so a duplicate sweep just overwrites the day's row with the latest
// numbers — safe and desired, since this only ever runs once near EOD in practice.
export async function claimMillingVarianceCheckDay(orgId: string, day: string): Promise<boolean> {
  const claimed = await Organization.findOneAndUpdate(
    { slug: orgId, 'settings.lastMillingVarianceCheckOn': { $ne: day } },
    { $set: { 'settings.lastMillingVarianceCheckOn': day } },
  ).lean()
  return Boolean(claimed)
}

export async function millingSnapshotSweep(orgId: string, now: Date = new Date()): Promise<MillingSnapshotResult> {
  const day = istDayKey(now)
  const plan = await computeMillingPlan(orgId, now)
  const demandByVariety = new Map(plan.campaigns.map(c => [c.variety, c.demandKg]))

  await Promise.all(plan.millable.map(m => MillingDailySnapshot.findOneAndUpdate(
    { orgId, day, variety: m.variety },
    { $set: { demandKg: demandByVariety.get(m.variety) ?? 0, poolKg: m.poolKg } },
    { upsert: true },
  )))

  let flagsRaised = 0
  if (await claimMillingVarianceCheckDay(orgId, day)) {
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const thresholdPct = org?.settings?.millingVarianceThresholdPct ?? 10
    for (const m of plan.millable) {
      const target = m.committedKg
      if (target == null || target <= 0) continue // nothing committed today = nothing to alarm on
      const { status, deltaPct } = computeVarianceStatus(m.producedKg, target, thresholdPct)
      if (status === 'on_target') continue
      const delta = m.producedKg - target
      await emitFlag({
        orgId, type: 'milling_variance', severity: 'critical', source: 'milling_snapshot_sweep',
        message: `${m.variety}: ${status} of ${Math.round(Math.abs(delta))}kg vs today's ${Math.round(target)}kg target (${Math.round(Math.abs(deltaPct ?? 0))}% off) — milled ${Math.round(m.producedKg)}kg.`,
        payload: { variety: m.variety, day, targetKg: target, actualKg: m.producedKg, deltaKg: delta, pctOff: Math.abs(deltaPct ?? 0) },
      })
      flagsRaised++
    }
  }

  return { orgId, day, varieties: plan.millable.length, flagsRaised }
}

export async function millingSnapshotSweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; flagsRaised: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let flagsRaised = 0
  for (const o of orgs) {
    const r = await millingSnapshotSweep((o as { slug: string }).slug, now)
    flagsRaised += r.flagsRaised
  }
  return { orgs: orgs.length, flagsRaised }
}
