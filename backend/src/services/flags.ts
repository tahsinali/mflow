import SystemFlag from '../models/SystemFlag'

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

// Write a SystemFlag (the uniform event every signal emits). orgId is required; status defaults
// to 'open'. This is the single producer entry point a future notification bus subscribes behind.
export async function emitFlag(partial: EmitFlagInput) {
  if (!partial.orgId) throw new Error('emitFlag: orgId required')
  if (!partial.type) throw new Error('emitFlag: type required')
  if (!partial.message) throw new Error('emitFlag: message required')
  if (!partial.source) throw new Error('emitFlag: source required')
  return SystemFlag.create({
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
}
