// Shared shapes for the compliance logs feature (Maintenance / Hygiene / Pest).
export type ComplianceType = 'maintenance' | 'hygiene' | 'pest'
export type Frequency = 'daily' | 'weekly' | 'monthly' | 'quarterly'

export interface Photo { url: string; uploadedAt?: string; by?: string }

export interface Schedule {
  _id: string
  type: ComplianceType
  title: string
  target?: string
  equipmentId?: string
  frequency: Frequency
  intervalDays?: number
  assignedTo?: string
  assignedToName?: string
  vendorId?: string
  requiresVerify?: boolean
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
  photos?: Photo[]
  verifiedByName?: string
  verifiedAt?: string
}

export interface Assignee { uid: string; displayName: string; roles: string[] }
export interface EquipmentOpt { _id: string; name: string; type: string; machineNumber?: number }

export const TYPE_LABEL: Record<ComplianceType, string> = {
  maintenance: 'Maintenance & Repair', hygiene: 'Hygiene', pest: 'Pest Control',
}
export const TYPE_PILL: Record<ComplianceType, string> = {
  maintenance: 'bg-sky-100 text-sky-700',
  hygiene: 'bg-emerald-100 text-emerald-700',
  pest: 'bg-orange-100 text-orange-700',
}
export const FREQ_LABEL: Record<Frequency, string> = {
  daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly',
}

// Indian DD/MM/YYYY, app-wide convention.
export const fmtDate = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
export const rupees = (n?: number) => (n == null ? '—' : `₹${Number(n).toLocaleString('en-IN')}`)
