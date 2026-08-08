import SystemFlag from '../models/SystemFlag'
import { emailCriticalFlag } from './flagEmail'

// Roles that see every flag (the spec: "managers see all").
export const MANAGER_ROLES = ['plant_manager', 'ops_manager']

// Pure: is a flag with this audience visible to this role?
// Managers see all; others see it if their role is targeted, or it's broadcast to 'common'.
export function flagVisibleToRole(audience: string[], role: string): boolean {
  if (MANAGER_ROLES.includes(role)) return true
  return audience.includes(role) || audience.includes('common')
}

export interface EmitFlagInput {
  orgId: string
  type: string
  message: string
  source: string
  severity?: 'info' | 'warning' | 'critical'
  audience?: string[]
  payload?: Record<string, unknown>
  createdBy?: string
}

// Retention: how long an open alarm stays on the Andon board before it ages out. Resolving (never
// deleting) keeps it in the DB and in traceability reports — traceAssembly reads flags of ANY status,
// so an aged-out alarm still appears in a batch's trace. Safety/quality-critical types are EXEMPT:
// a real unresolved food-safety issue must stay open until a human clears it, no matter how old.
export const FLAG_RETENTION_DAYS = 90
export const RETENTION_EXEMPT_TYPES = [
  'compliance_fail', 'qc_hold', 'stock_discrepancy', 'traceability_gap',
  'fg_dispatch_no_stock', 'completion_variance', 'grain_inspection_pending',
]

// Auto-resolve open flags older than the retention window (except exempt types). Returns the count
// aged out. Runs in the daily housekeeping sweep. Bulk update — one query, no per-doc round-trips.
export async function resolveAgedFlags(orgId: string, now: Date = new Date(), retentionDays = FLAG_RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000)
  const r = await SystemFlag.updateMany(
    { orgId, status: 'open', type: { $nin: RETENTION_EXEMPT_TYPES }, createdAt: { $lt: cutoff } },
    { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } },
  )
  return r.modifiedCount ?? 0
}

// Write a SystemFlag (the uniform event every signal emits). orgId is required; status defaults
// to 'open'. This is the single producer entry point the notification bridge sits behind: after the
// row is written, a handful of CRITICAL types also email the routed roles immediately (emailCriticalFlag
// is a no-op for everything else). The email is best-effort and awaited so it reliably completes within
// the request on scale-to-zero Cloud Run — it never throws, so it can't break the flag or the caller.
export async function emitFlag(partial: EmitFlagInput) {
  if (!partial.orgId) throw new Error('emitFlag: orgId required')
  if (!partial.type) throw new Error('emitFlag: type required')
  if (!partial.message) throw new Error('emitFlag: message required')
  if (!partial.source) throw new Error('emitFlag: source required')
  const flag = await SystemFlag.create({
    orgId: partial.orgId,
    type: partial.type,
    message: partial.message,
    source: partial.source,
    severity: partial.severity ?? 'info',
    audience: partial.audience ?? ['common'],
    payload: partial.payload ?? {},
    createdBy: partial.createdBy,
    status: 'open',
  })
  await emailCriticalFlag({ orgId: partial.orgId, type: partial.type, severity: partial.severity ?? 'info', message: partial.message })
  return flag
}
