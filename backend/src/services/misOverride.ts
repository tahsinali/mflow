import MisOverride from '../models/MisOverride'
import { PNL_LINE_BY_KEY } from './pnlLines'

export type OverrideMap = Record<string, Record<string, number>>   // lineKey -> channelKey -> ₹

/** Sanitise an incoming overrides object to the allowlist: known P&L line keys, string channel keys,
 *  finite non-negative numbers. Anything else is dropped (never trusted from the request body). */
export function sanitizeOverrides(raw: unknown): OverrideMap {
  const out: OverrideMap = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [lineKey, channels] of Object.entries(raw as Record<string, unknown>)) {
    // DTC revenue is the one non-line key: typed in for the DTC channel only (services/pnl.ts DTC_KEY).
    const dtcRevenue = lineKey === '__revenue__'
    if (!PNL_LINE_BY_KEY[lineKey] && !dtcRevenue) continue
    if (!channels || typeof channels !== 'object') continue
    const cleaned: Record<string, number> = {}
    for (const [ch, v] of Object.entries(channels as Record<string, unknown>)) {
      const n = Number(v)
      if (dtcRevenue && ch !== 'dtc') continue
      if (typeof ch === 'string' && ch && Number.isFinite(n) && n >= 0) cleaned[ch] = Math.round(n)
    }
    if (Object.keys(cleaned).length) out[lineKey] = cleaned
  }
  return out
}

export async function getOverrides(orgId: string, month: string): Promise<OverrideMap> {
  const doc = await MisOverride.findOne({ orgId, month }).select('overrides').lean() as any
  return (doc?.overrides ?? {}) as OverrideMap
}

/** Replace the month's stored overrides (already sanitised). Upserts one doc per (orgId, month). */
export async function setOverrides(orgId: string, month: string, overrides: OverrideMap, uid: string): Promise<void> {
  await MisOverride.updateOne(
    { orgId, month },
    { $set: { overrides, updatedBy: uid }, $setOnInsert: { orgId, month } },
    { upsert: true },
  )
}

/** Whether the month's unlogged bank-spend adjustment is folded into the P&L (services/pnl.ts). */
export async function getUnloggedApplied(orgId: string, month: string): Promise<boolean> {
  const doc = await MisOverride.findOne({ orgId, month }).select('unloggedApplied').lean() as any
  return !!doc?.unloggedApplied
}

/** Turn the month's unlogged adjustment on or off. Upserts the same one-doc-per-month record. */
export async function setUnloggedApplied(orgId: string, month: string, applied: boolean, uid: string): Promise<void> {
  await MisOverride.updateOne(
    { orgId, month },
    {
      $set: {
        unloggedApplied: applied, updatedBy: uid,
        unloggedAppliedAt: applied ? new Date() : null,
        unloggedAppliedBy: applied ? uid : '',
      },
      $setOnInsert: { orgId, month },
    },
    { upsert: true },
  )
}
