import { LAUNCH_STAGES, type LaunchStage, type LaunchItemStatus } from '../constants/launchStages'
import { LAUNCH_TEMPLATE } from '../constants/launchTemplate'

// Derived read model for the launch board. PURE — no DB access, no model imports — so it unit-tests
// in isolation and so the route can compute the whole payload server-side (the page renders with no
// client-side date logic).

export interface LaunchItemLike {
  key: string
  stage: LaunchStage
  status: LaunchItemStatus
  dueDate?: Date | null
  link?: string
}

/** 'ok' green · 'late' amber · 'blocked' red · 'idle' plain · 'na' dashed. */
export type StageTone = 'ok' | 'late' | 'blocked' | 'idle' | 'na'

const IST_MS = 5.5 * 60 * 60 * 1000

// Start of the IST calendar day containing `d`. Duplicated (4 lines) rather than imported from
// services/fgValueReport, which pulls in Mongoose models and would cost this module its purity.
function startOfIstDay(d: Date): Date {
  const ist = new Date(d.getTime() + IST_MS)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_MS)
}

/** An item is overdue only once its due day has PASSED — due today is not yet late. */
export function isOverdue(item: LaunchItemLike, now = new Date()): boolean {
  if (item.status === 'done' || item.status === 'na' || !item.dueDate) return false
  return startOfIstDay(new Date(item.dueDate)).getTime() < startOfIstDay(now).getTime()
}

/** Whole IST days a still-open item is past its due day: 0 = due today, >0 = late, null = nothing
 *  to say (done, n/a, no due date, or still in the future). Computed here so the page renders the
 *  "— 18d late" annotation without doing any date maths of its own. */
export function daysLate(item: LaunchItemLike, now = new Date()): number | null {
  if (item.status === 'done' || item.status === 'na' || !item.dueDate) return null
  const diff = startOfIstDay(now).getTime() - startOfIstDay(new Date(item.dueDate)).getTime()
  return diff >= 0 ? Math.round(diff / (24 * 60 * 60 * 1000)) : null
}

// One rule, applied per stage, with NO ordering in it:
//   any blocked → red · else any overdue → amber · else all done → green · else plain · all n/a → dashed
// That independence is what keeps the board honest: read left to right it looks like progress, but
// it never claims to be.
export function stageTone(items: LaunchItemLike[], now = new Date()): StageTone {
  if (!items.length) return 'idle'                       // an empty stage asserts nothing
  const live = items.filter(i => i.status !== 'na')
  if (!live.length) return 'na'                          // every item marked not-applicable
  if (live.some(i => i.status === 'blocked')) return 'blocked'
  if (live.some(i => isOverdue(i, now))) return 'late'
  if (live.every(i => i.status === 'done')) return 'ok'
  return 'idle'
}

export interface LaunchCounts { done: number; total: number; open: number; blocked: number; overdue: number }

/** `n/a` items are excluded from BOTH numerator and denominator — '12 of 16 done' counts real work. */
export function launchCounts(items: LaunchItemLike[], now = new Date()): LaunchCounts {
  const live = items.filter(i => i.status !== 'na')
  return {
    total: live.length,
    done: live.filter(i => i.status === 'done').length,
    open: live.filter(i => i.status === 'open').length,
    blocked: live.filter(i => i.status === 'blocked').length,
    overdue: live.filter(i => isOverdue(i, now)).length,
  }
}

/** Per-stage tones, in display order, for one launch. */
export function stageTones(items: LaunchItemLike[], now = new Date()): Record<LaunchStage, StageTone> {
  const out = {} as Record<LaunchStage, StageTone>
  for (const stage of LAUNCH_STAGES) out[stage] = stageTone(items.filter(i => i.stage === stage), now)
  return out
}

// Links are stored unresolved and substituted AT READ TIME, not at seed time, because clientSku /
// grainVariety usually arrive weeks after the launch is created. An unresolved token yields NO link
// rather than a broken path — an unlinked item is a normal early state, not an error.
export function resolveItemLink(
  link: string | undefined | null,
  launch: { clientSku?: string | null; grainVariety?: string | null },
): string | null {
  if (!link) return null
  const values: Record<string, string | null | undefined> = {
    clientSku: launch.clientSku, grainVariety: launch.grainVariety,
  }
  let unresolved = false
  const out = link.replace(/:(clientSku|grainVariety)\b/g, (_m, token: string) => {
    const v = values[token]
    if (!v) { unresolved = true; return '' }
    return encodeURIComponent(v)
  })
  return unresolved ? null : out
}

/** Snapshot the template onto a new launch. */
export function seedItemsFromTemplate() {
  return LAUNCH_TEMPLATE.map(t => ({
    key: t.key, stage: t.stage, title: t.title, status: 'open' as const,
    ownerUid: '', ownerName: '', notes: '', blockedReason: '', link: t.link ?? '',
  }))
}
