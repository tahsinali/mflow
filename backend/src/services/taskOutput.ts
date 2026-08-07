import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'

// The output-producing task types. Each records a quantity the workflow passes forward — kg milled,
// sieved, or blended; or pouches coded, labelled, or packed. Completing one with ZERO recorded output
// means nothing reached the next station: the work is stalled, not done. Since a completed task
// unlocks its dependents, letting it through would advance the job on a lie — so completion is blocked.
//
// Deliberately EXCLUDED (they legitimately produce no unit): QC checks & gates (grain/incoming
// inspection, trial PSD, moisture, QC gate 2), batch-code release/approval, print-&-photograph sample,
// sieve setup / choker log / post-run clean, and dispatch (units live on the challan). Forcing a unit
// on a QC gate would make recording a rejection impossible.
export const OUTPUT_PRODUCING_TASKS = new Set<string>([
  'miller_milling', 'siever_sieve_run', 'blender_blend_mix',
  'packer_code_all_pouches', 'packer_apply_labels', 'packer_box_and_carton',
])

// Quantity an output-producing task has recorded for a job so far. DB-derived — from the same records
// downstream steps read (mill runs, sub-lots, pack tallies), not the submitted completionData, so it
// can't be spoofed by an empty payload. The unit differs by stage (kg vs pouch count); the gate only
// cares about >0 vs 0. A non-producing task type returns Infinity, so it is never gated.
export async function recordedTaskOutput(orgId: string, jobId: string, taskType: string): Promise<number> {
  if (taskType === 'miller_milling') {
    const runs = await MillRun.find({ orgId, jobId }).select('hopperLoads').lean()
    return runs.reduce((s, r) =>
      s + (((r as { hopperLoads?: Array<{ kg: number }> }).hopperLoads) ?? []).reduce((a, l) => a + (Number(l.kg) || 0), 0), 0)
  }
  if (taskType === 'siever_sieve_run' || taskType === 'blender_blend_mix') {
    // Sub-lots are the sieve/blend output record (routes/sublots.ts). kg is the modern measure; fall
    // back to drumCount for any legacy drum-tracked lot so a real production isn't read as zero.
    const lots = await SubLot.find({ orgId, jobId }).select('kg drumCount').lean()
    return lots.reduce((s, l) => s + (Number((l as { kg?: number }).kg) || Number((l as { drumCount?: number }).drumCount) || 0), 0)
  }
  if (taskType === 'packer_code_all_pouches' || taskType === 'packer_apply_labels' || taskType === 'packer_box_and_carton') {
    const tallies = await PackTally.find({ orgId, jobId, taskType }).select('count').lean()
    return tallies.reduce((s, t) => s + (Number((t as { count?: number }).count) || 0), 0)
  }
  return Infinity
}
