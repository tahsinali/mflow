import ComplianceSchedule from '../models/ComplianceSchedule'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
import { istStartOfToday, COMPLIANCE_TYPES, type ComplianceType } from './compliance'

export interface ComplianceSweepResult {
  orgId: string
  day: string
  overdue: number
  byType: Record<ComplianceType, number>
  flagged: boolean
}

const TYPE_LABEL: Record<ComplianceType, string> = {
  maintenance: 'maintenance', hygiene: 'hygiene', pest: 'pest control',
}

// Daily overdue check for one org: how many active compliance schedules are past their next-due date
// with nothing recorded. Raises ONE consolidated warning flag (idempotent per IST day — re-running
// updates the same flag rather than piling up), mirroring the QC not-tested digest. No overdue → no
// alarm, and a stale flag is resolved once everything is caught up.
export async function complianceOverdueSweep(orgId: string, now = new Date()): Promise<ComplianceSweepResult> {
  const start = istStartOfToday(now)
  const day = new Date(start.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

  const overdueDocs = await ComplianceSchedule.find({
    orgId, active: true, nextDueAt: { $lt: start },
  }).select('type').lean()

  const byType: Record<ComplianceType, number> = { maintenance: 0, hygiene: 0, pest: 0 }
  for (const d of overdueDocs) byType[(d as any).type as ComplianceType]++
  const overdue = overdueDocs.length

  const existing = await SystemFlag.findOne({ orgId, type: 'compliance_overdue', 'payload.day': day })
  let flagged = false
  if (overdue > 0) {
    const breakdown = COMPLIANCE_TYPES.filter(t => byType[t] > 0).map(t => `${byType[t]} ${TYPE_LABEL[t]}`).join(', ')
    const message = `${overdue} compliance ${overdue === 1 ? 'activity is' : 'activities are'} overdue (${breakdown}).`
    const payload = { day, overdue, byType }
    if (existing) {
      existing.set({ message, severity: 'warning', status: 'open', payload })
      await existing.save()
    } else {
      await emitFlag({
        orgId, type: 'compliance_overdue', source: 'compliance', severity: 'warning',
        audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'], message, payload,
      })
    }
    flagged = true
  } else if (existing) {
    existing.set({ status: 'resolved', payload: { day, overdue, byType } })
    await existing.save()
  }
  return { orgId, day, overdue, byType, flagged }
}

// Cron entry point: sweep every org.
export async function complianceOverdueSweepAllOrgs(now = new Date()): Promise<ComplianceSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: ComplianceSweepResult[] = []
  for (const o of orgs) out.push(await complianceOverdueSweep((o as any).slug, now))
  return out
}
