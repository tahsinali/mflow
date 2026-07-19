import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'
import { sendResendEmail } from './email'
import { emailsForRoles } from './roleRecipients'
import { lapsedProducts, VALIDITY_MONTHS, LAPSED_CONTACT } from './externalLabTests'

// Daily check: which products no longer have a current independent lab report?
//
// This matters more than an ordinary reminder because the consequence is customer-facing — once a
// report lapses, the traceability document tells the customer to write in and demand one. The alarm
// exists so the team finds out before the customer does.

export const LAPSED_FLAG_TYPE = 'external_lab_lapsed'
const ALERT_ROLES = ['quality_manager', 'plant_manager']

export interface LabSweepResult {
  orgId: string
  lapsed: { productKey: string; lastTestedAt: Date; validUntil: Date }[]
  flagged: number
  emailed: string[]
}

export async function labTestSweep(orgId: string): Promise<LabSweepResult> {
  const lapsed = await lapsedProducts(orgId)
  if (!lapsed.length) return { orgId, lapsed: [], flagged: 0, emailed: [] }

  // One open flag per product — re-running daily must not pile up duplicates.
  let flagged = 0
  for (const l of lapsed) {
    const existing = await SystemFlag.findOne({
      orgId, type: LAPSED_FLAG_TYPE, status: { $ne: 'resolved' }, 'payload.productKey': l.productKey,
    })
    if (existing) continue
    await emitFlag({
      orgId, type: LAPSED_FLAG_TYPE, severity: 'warning', source: 'external_lab',
      audience: ALERT_ROLES,
      message: `External lab report for ${l.productKey} expired on ${l.validUntil.toISOString().slice(0, 10)} — traceability reports now tell customers to ask us for one.`,
      payload: { productKey: l.productKey, lastTestedAt: l.lastTestedAt, validUntil: l.validUntil },
    })
    flagged++
  }

  // Email is addressed to ROLES, so it follows whoever holds the job rather than a stale address list.
  const to = await emailsForRoles(orgId, ALERT_ROLES)
  if (!to.length || !flagged) return { orgId, lapsed, flagged, emailed: [] }

  const rows = lapsed.map(l =>
    `${l.productKey} — last tested ${l.lastTestedAt.toISOString().slice(0, 10)}, expired ${l.validUntil.toISOString().slice(0, 10)}`)
  const sent = await sendResendEmail(
    to,
    `Independent lab reports overdue (${lapsed.length})`,
    `<p>These products have no current independent laboratory report. MillStory's standard is a test every ${VALIDITY_MONTHS} months.</p>
     <ul>${rows.map(r => `<li>${r}</li>`).join('')}</ul>
     <p><b>Traceability reports for these products now tell the customer</b> that the last external test is past our standard, and invite them to write to ${LAPSED_CONTACT} and demand one.</p>
     <p>Upload a new report under Quality → Lab Reports.</p>`,
    `Products with no current independent lab report (standard: every ${VALIDITY_MONTHS} months):\n${rows.join('\n')}\n\nTraceability reports now tell customers to write to ${LAPSED_CONTACT} and demand a report. Upload a new one under Quality > Lab Reports.`,
  )
  return { orgId, lapsed, flagged, emailed: sent ? to : [] }
}

export async function labTestSweepAllOrgs(): Promise<LabSweepResult[]> {
  const orgs = await Organization.find({}).select('slug').lean()
  const out: LabSweepResult[] = []
  for (const o of orgs as any[]) {
    // One org's failure must not stop the rest of the sweep.
    try { out.push(await labTestSweep(o.slug)) } catch (e: any) { console.error('[lab sweep]', o.slug, e.message) }
  }
  return out
}
