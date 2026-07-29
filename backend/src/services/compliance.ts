import { hasRole } from '../middleware/auth'
import { isSafePhotoUrl, MAX_PHOTOS } from './photos'
import type { Response } from 'express'

export type ComplianceType = 'maintenance' | 'hygiene' | 'pest' | 'general'
export const COMPLIANCE_TYPES: ComplianceType[] = ['maintenance', 'hygiene', 'pest', 'general']
export type Frequency = 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'quarterly'
export const FREQUENCIES: Frequency[] = ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly']

const IST = 5.5 * 3600 * 1000

// Start-of-today in IST (the floor runs on IST), returned as the UTC instant of IST-midnight.
export function istStartOfToday(now = new Date()): Date {
  const shifted = new Date(now.getTime() + IST)
  const y = shifted.getUTCFullYear(), m = shifted.getUTCMonth(), d = shifted.getUTCDate()
  return new Date(Date.UTC(y, m, d) - IST)
}

// The next due date after completing on `from`: advance one whole period. An intervalDays override
// wins over the named frequency. Anchored to IST-midnight so due dates are clean calendar days.
export function advanceDue(from: Date, frequency: Frequency, intervalDays?: number | null): Date {
  const base = istStartOfToday(from) // snap to the IST day the work was done
  const ms = base.getTime()
  if (intervalDays && intervalDays > 0) return new Date(ms + intervalDays * 24 * 3600 * 1000)
  switch (frequency) {
    case 'daily': return new Date(ms + 24 * 3600 * 1000)
    case 'weekly': return new Date(ms + 7 * 24 * 3600 * 1000)
    case 'biweekly': return new Date(ms + 14 * 24 * 3600 * 1000)
    case 'monthly': return addMonthsIst(base, 1)
    case 'quarterly': return addMonthsIst(base, 3)
  }
}

// ── assignment ──────────────────────────────────────────────────────────────────
// A schedule may name several people AND several roles. `assignedUids`/`assignedRoles` are the
// source of truth; the legacy singular fields are still written (first entry mirrored) so older
// readers keep working, and they are the ONLY thing pre-existing documents carry. Always read
// assignment through these helpers rather than touching either shape directly — that is what makes
// the multi-assign rollout migration-free.
export interface Assignment {
  assignedTo?: string
  assignedRole?: string
  assignedUids?: string[]
  assignedRoles?: string[]
}

export function assignedUidsOf(s: Assignment): string[] {
  if (s.assignedUids?.length) return s.assignedUids
  return s.assignedTo ? [s.assignedTo] : []
}

export function assignedRolesOf(s: Assignment): string[] {
  if (s.assignedRoles?.length) return s.assignedRoles
  return s.assignedRole ? [s.assignedRole] : []
}

// Does this schedule land on more than one person? Every assignee owes their own completion, so a
// single shared `nextDueAt` stops being meaningful the moment there are two of them — one worker
// logging it would wrongly clear the item for everyone else. Fan-out schedules therefore derive due
// dates per person from that person's own logs, and `nextDueAt` degrades to a first-due anchor.
// A role always fans out (its membership can change under us); a lone named individual never does.
export function fansOut(s: Assignment): boolean {
  return assignedRolesOf(s).length > 0 || assignedUidsOf(s).length > 1
}

// Is this schedule mine to complete — named directly, or via any role I hold?
export function isAssignedToMe(s: Assignment, uid: string, roles: string[]): boolean {
  if (assignedUidsOf(s).includes(uid)) return true
  const fanRoles = assignedRolesOf(s)
  return fanRoles.some(r => roles.includes(r))
}

// One person's next-due date for a fan-out schedule. Such schedules have no shared due state —
// each worker's clock is their own last completion. Never completed it yet → the schedule's shared
// `nextDueAt` is the first-due anchor for everyone it fans out to.
export function personalNextDue(
  schedule: { nextDueAt: Date | string; frequency: Frequency; intervalDays?: number | null },
  lastCompletedAt?: Date | null,
): Date {
  if (!lastCompletedAt) return new Date(schedule.nextDueAt)
  return advanceDue(lastCompletedAt, schedule.frequency, schedule.intervalDays)
}

// Add calendar months while keeping the date anchored to IST-midnight.
function addMonthsIst(base: Date, months: number): Date {
  const shifted = new Date(base.getTime() + IST)
  const y = shifted.getUTCFullYear(), m = shifted.getUTCMonth(), d = shifted.getUTCDate()
  return new Date(Date.UTC(y, m + months, d) - IST)
}

export function isPlantManager(res: Response): boolean {
  return hasRole(res, 'plant_manager')
}

// ₹-visibility: strip cost out of a log's details for anyone who is not a plant_manager. Returns a
// shallow-cloned details object so the caller never mutates the lean doc.
export function stripCost(details: Record<string, unknown> | undefined, canSeeMoney: boolean): Record<string, unknown> {
  const d = { ...(details ?? {}) }
  if (!canSeeMoney) delete d.cost
  return d
}

// Allowlist the type-specific `details` bag — never spread req.body into the model.
export function pickDetails(type: ComplianceType, raw: any): Record<string, unknown> {
  const b = raw ?? {}
  const out: Record<string, unknown> = {}
  const str = (k: string, max = 300) => { if (typeof b[k] === 'string' && b[k].trim()) out[k] = b[k].trim().slice(0, max) }
  const num = (k: string) => { const n = Number(b[k]); if (b[k] != null && Number.isFinite(n) && n >= 0) out[k] = n }
  if (type === 'maintenance') {
    if (['preventive', 'breakdown', 'calibration', 'repair'].includes(b.kind)) out.kind = b.kind
    str('partsReplaced'); num('downtimeMinutes'); num('cost')
  } else if (type === 'hygiene') {
    str('cleaningAgent'); str('method')
  } else if (type === 'pest') {
    str('stationsChecked', 120); str('activityFound'); str('actionTaken'); num('cost')
  }
  return out
}

// A schedule's checklist / yes-no-question definitions: free-text lines from the setup form. Trim,
// drop blanks, de-dupe, cap length and count so a paste can't blow up every log that snapshots it.
export function pickLabelList(raw: any): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const label = item.trim().slice(0, 120)
    if (!label || seen.has(label)) continue
    seen.add(label)
    out.push(label)
    if (out.length === 20) break
  }
  return out
}

// Checklist state on a log entry. The LABELS are authoritative from the schedule — the client only
// gets to say which ones were ticked, so a tampered request can't rewrite what was attested to.
export function pickChecklistState(defs: string[], raw: any): { label: string; checked: boolean }[] {
  const ticked = new Set<string>(
    Array.isArray(raw)
      ? raw.map(r => (typeof r === 'string' ? r : r?.checked ? r?.label : null)).filter((x: any) => typeof x === 'string')
      : [],
  )
  return defs.map(label => ({ label, checked: ticked.has(label) }))
}

// Yes/no answers on a log entry. Same rule as the checklist: the QUESTIONS are authoritative from
// the schedule, the client only supplies answers, and anything not answered stays ''.
export function pickAnswerState(defs: string[], raw: any): { label: string; answer: 'yes' | 'no' | '' }[] {
  const given = new Map<string, 'yes' | 'no'>()
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (typeof r?.label !== 'string') continue
      if (r.answer === 'yes' || r.answer === 'no') given.set(r.label, r.answer)
    }
  }
  return defs.map(label => ({ label, answer: given.get(label) ?? '' }))
}

// Photos arrive as Firebase Storage download URLs from the client. Keep only URLs on our own storage
// hosts (same allowlist as every other photo path — these aren't fetched server-side today, but that
// is one feature away and a bare https check would then be an SSRF hole), cap, and stamp the uploader.
export function pickPhotos(raw: any, uid: string): { url: string; by: string }[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(p => (typeof p === 'string' ? p : p?.url))
    .filter(isSafePhotoUrl)
    .slice(0, MAX_PHOTOS)
    .map((url: string) => ({ url, by: uid }))
}

export const INCIDENT_URGENCIES = ['note', 'attention', 'stop_work'] as const

// Incident payload allowlist. Returns null when the shape is invalid so the route can 400 rather
// than silently storing an empty incident that nobody can triage.
export function pickIncident(raw: any): { urgency: string; location: string } | null {
  const urgency = raw?.urgency
  if (!(INCIDENT_URGENCIES as readonly string[]).includes(urgency)) return null
  return {
    urgency,
    location: typeof raw?.location === 'string' ? raw.location.trim().slice(0, 160) : '',
  }
}
