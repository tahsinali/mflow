import Task from '../models/Task'
import Organization from '../models/Organization'
import SystemFlag from '../models/SystemFlag'
import { emitFlag } from './flags'

// The quality/testing task types that carry a pass / fail / not_tested verdict. A task completed
// with result === 'not_tested' means the check was skipped — the digest counts these.
export const QC_TEST_TASK_TYPES = [
  'qm_grain_inspection', 'qm_incoming_goods_check', 'qm_flour_moisture_test',
  'qm_metal_detection', 'qm_qc_gate_1', 'qm_qc_gate_2', 'qm_trial_psd_check',
]

// Today's window in IST (the floor runs on IST), returned as a UTC [start, end) + a YYYY-MM-DD key.
function istDayWindow(now = new Date()) {
  const IST = 5.5 * 3600 * 1000
  const shifted = new Date(now.getTime() + IST)
  const y = shifted.getUTCFullYear(), m = shifted.getUTCMonth(), d = shifted.getUTCDate()
  const start = new Date(Date.UTC(y, m, d) - IST)
  const end = new Date(start.getTime() + 24 * 3600 * 1000)
  const day = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return { start, end, day }
}

export interface QcDigestResult { orgId: string; day: string; tested: number; notTested: number; flagged: boolean }

// Consolidated end-of-day QC integrity check for one org: of the testing tasks completed today, how
// many were recorded as "Not Tested". Raises ONE warning flag when any were skipped (idempotent per
// day — re-running updates the same flag rather than piling up). No alarm when everything was tested.
export async function qcNotTestedDigest(orgId: string, now = new Date()): Promise<QcDigestResult> {
  const { start, end, day } = istDayWindow(now)
  const tasks = await Task.find({
    orgId, taskType: { $in: QC_TEST_TASK_TYPES }, status: 'done', completedAt: { $gte: start, $lt: end },
  }).select('completionData').lean()

  const tested = tasks.length
  const notTested = tasks.filter(t => (t as any).completionData?.result === 'not_tested').length

  let flagged = false
  const existing = await SystemFlag.findOne({ orgId, type: 'qc_not_tested_digest', 'payload.day': day })
  if (notTested > 0) {
    const message = `${notTested} of ${tested} testing task${tested === 1 ? '' : 's'} were not performed (marked "Proceed w/o test") today.`
    if (existing) {
      existing.set({ message, severity: 'warning', status: 'open', payload: { day, tested, notTested } })
      await existing.save()
    } else {
      await emitFlag({
        orgId, type: 'qc_not_tested_digest', source: 'quality', severity: 'warning',
        audience: ['quality_manager'], message, payload: { day, tested, notTested },
      })
    }
    flagged = true
  } else if (existing) {
    // Everything got tested (e.g. after a correction) — clear a stale digest flag.
    existing.set({ status: 'resolved', payload: { day, tested, notTested } })
    await existing.save()
  }
  return { orgId, day, tested, notTested, flagged }
}

// Cron entry point: run the digest for every org.
export async function qcNotTestedDigestAllOrgs(now = new Date()): Promise<QcDigestResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: QcDigestResult[] = []
  for (const o of orgs) out.push(await qcNotTestedDigest((o as any).slug, now))
  return out
}
