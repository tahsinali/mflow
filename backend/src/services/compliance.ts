import { hasRole } from '../middleware/auth'
import { isSafePhotoUrl } from './photos'
import type { Response } from 'express'

export type ComplianceType = 'maintenance' | 'hygiene' | 'pest'
export const COMPLIANCE_TYPES: ComplianceType[] = ['maintenance', 'hygiene', 'pest']
export type Frequency = 'daily' | 'weekly' | 'monthly' | 'quarterly'
export const FREQUENCIES: Frequency[] = ['daily', 'weekly', 'monthly', 'quarterly']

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
    case 'monthly': return addMonthsIst(base, 1)
    case 'quarterly': return addMonthsIst(base, 3)
  }
}

// One person's next-due date for a (role-assigned) schedule. Role schedules have no shared due state —
// each worker's clock is their own last completion. Never completed it yet → the schedule's shared
// `nextDueAt` is the first-due anchor for everyone in the role.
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

// Photos arrive as Firebase Storage download URLs from the client. Keep only URLs on our own storage
// hosts (same allowlist as every other photo path — these aren't fetched server-side today, but that
// is one feature away and a bare https check would then be an SSRF hole), cap, and stamp the uploader.
export function pickPhotos(raw: any, uid: string): { url: string; by: string }[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(p => (typeof p === 'string' ? p : p?.url))
    .filter(isSafePhotoUrl)
    .slice(0, 6)
    .map((url: string) => ({ url, by: uid }))
}
