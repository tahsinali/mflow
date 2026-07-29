// Shared shapes for the compliance logs feature (Maintenance / Hygiene / Pest / General).
export type ComplianceType = 'maintenance' | 'hygiene' | 'pest' | 'general'
export type Frequency = 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'quarterly'

export interface Photo { url: string; uploadedAt?: string; by?: string }
export interface ChecklistItem { label: string; checked: boolean }
export interface AnswerItem { label: string; answer: 'yes' | 'no' | '' }

export type VerifyState = 'not_required' | 'awaiting' | 'passed' | 'failed'
export const VERIFY_LABEL: Record<VerifyState, string> = {
  not_required: 'Recorded', awaiting: 'Awaiting verification', passed: 'Verified', failed: 'Failed',
}
export const ROLE_SHORT = (r?: string) => {
  // '' is a real value (verifierRoleFor returns it when the ladder terminates), and `??`
  // doesn't catch it — fall back explicitly so we never render a blank verifier role.
  if (!r) return 'a verifier'
  return ({ supervisor: 'supervisor', ops_manager: 'ops manager', plant_manager: 'plant manager' } as Record<string, string>)[r] ?? r
}

export interface Schedule {
  _id: string
  type: ComplianceType
  title: string
  target?: string
  equipmentId?: string
  frequency: Frequency
  intervalDays?: number
  // Multi-assign: any number of named people plus any number of roles, each owing their own
  // completion. The singular fields are legacy mirrors the server still writes — read the arrays.
  assignedUids?: string[]
  assignedNames?: string[]
  assignedRoles?: string[]
  assignedTo?: string
  assignedToName?: string
  assignedRole?: string
  vendorId?: string
  checklist?: string[]
  questions?: string[]
  // Reference-only "what to bring" for this recurring task. Not a stock movement.
  materials?: { item: string; qty?: number; unit?: string; cost?: number }[]
  requiresVerify?: boolean
  // Named verifiers: specific people who sign off, overriding the role ladder. `verifierNames` is
  // parallel to `verifierUids`, denormalised for display (survives an account being deactivated so
  // the setup screen can still name who to reassign). Empty = fall back to the ladder.
  verifierUids?: string[]
  verifierNames?: string[]
  // Resolved server-side from the verification ladder — '' means the ladder terminated
  // (e.g. performer is plant_manager) and there is genuinely no one to verify. The
  // browser must never re-derive this; always trust the server's hint as-is.
  verifyRoleHint?: string
  // Named-verifier equivalent of verifyRoleHint: the people who will check this (excluding the
  // worker). Present instead of verifyRoleHint when the schedule names verifiers.
  verifyNamesHint?: string[]
  nextDueAt: string
  lastCompletedAt?: string
}

export interface LogEntry {
  _id: string
  type: ComplianceType
  scheduleId?: string
  target?: string
  performedAt: string
  performedByName?: string
  externalPerformer?: string
  result: 'ok' | 'fail'
  notes?: string
  details?: Record<string, any>
  checklist?: ChecklistItem[]
  answers?: AnswerItem[]
  requiresVerify?: boolean
  verifyState?: VerifyState
  verifyRole?: string
  verifyNames?: string[]   // named verifiers snapshotted on the log (empty ⇒ verifyRole applies)
  failReason?: string
  attempt?: number
  reworkOfLogId?: string
  performedBy?: string
  // Only populated on rework items (GET /mine) — the parent schedule, so the redo form is identical
  // to the original (checklist, questions, requiresVerify + verifyRoleHint). null if since deleted.
  schedule?: Schedule | null
  photos?: Photo[]
  verifiedByName?: string
  verifiedAt?: string
}

export interface Assignee { uid: string; displayName: string; roles: string[] }

// Read a schedule's assignment, tolerating both the multi-assign arrays and the legacy singular
// fields that pre-multi-assign documents still carry on their own.
export const scheduleUids = (s: Schedule): string[] =>
  s.assignedUids?.length ? s.assignedUids : (s.assignedTo ? [s.assignedTo] : [])
export const scheduleNames = (s: Schedule): string[] =>
  s.assignedNames?.length ? s.assignedNames : (s.assignedToName ? [s.assignedToName] : [])
export const scheduleRoles = (s: Schedule): string[] =>
  s.assignedRoles?.length ? s.assignedRoles : (s.assignedRole ? [s.assignedRole] : [])
// More than one person on the hook ⇒ per-person due dates, so the list date is a "from" anchor.
export const scheduleFansOut = (s: Schedule): boolean =>
  scheduleRoles(s).length > 0 || scheduleUids(s).length > 1
export interface EquipmentOpt { _id: string; name: string; type: string; machineNumber?: number }

export const TYPE_LABEL: Record<ComplianceType, string> = {
  maintenance: 'Maintenance & Repair', hygiene: 'Hygiene', pest: 'Pest Control', general: 'General',
}
export const TYPE_PILL: Record<ComplianceType, string> = {
  maintenance: 'bg-sky-100 text-sky-700',
  hygiene: 'bg-emerald-100 text-emerald-700',
  pest: 'bg-orange-100 text-orange-700',
  general: 'bg-slate-100 text-slate-700',
}
export const FREQ_LABEL: Record<Frequency, string> = {
  daily: 'Daily', weekly: 'Weekly', biweekly: 'Bi-weekly', monthly: 'Monthly', quarterly: 'Quarterly',
}

// Roles a compliance activity can be assigned to (fan-out: everyone with the role must complete it).
// Mirrors the backend ROLES set; label for display.
export const ASSIGNABLE_ROLES: { value: string; label: string }[] = [
  { value: 'housekeeping', label: 'Housekeeping' },
  { value: 'packer', label: 'Packers' },
  { value: 'siever', label: 'Sievers' },
  { value: 'miller', label: 'Millers' },
  { value: 'inventory_manager', label: 'Inventory Managers' },
  { value: 'supervisor', label: 'Supervisors' },
  { value: 'quality_manager', label: 'Quality Managers' },
  { value: 'ops_manager', label: 'Ops Managers' },
  { value: 'plant_manager', label: 'Plant Managers' },
]
export const ROLE_LABEL = (r?: string) => ASSIGNABLE_ROLES.find(x => x.value === r)?.label ?? r ?? ''

// Indian DD/MM/YYYY, app-wide convention.
export const fmtDate = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
export const rupees = (n?: number) => (n == null ? '—' : `₹${Number(n).toLocaleString('en-IN')}`)
