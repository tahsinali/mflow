import PackTally from '../models/PackTally'
import SystemFlag from '../models/SystemFlag'
import { STOCK_ALARM_AUDIENCE } from './availability'

// Fire an informational alarm when a gated packing task completes with a tallied total != target
// (under OR over). Packing-scoped for now; the universal "all tasks" completion-variance alarm is a
// separate project. Returns true if an alarm was raised.
export async function recordCompletionVariance(
  orgId: string, jobId: string, taskId: string, taskType: string, target: number, label: string,
): Promise<boolean> {
  if (!target || target <= 0) return false
  const tallies = await PackTally.find({ orgId, jobId, taskType }).select('count').lean()
  const total = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
  if (total === target) return false
  const variance = total - target
  const verb = variance > 0 ? 'over' : 'under'
  const message = `${label} ${taskType}: logged ${total} of ${target} (${Math.abs(variance)} ${verb} target)`
  await SystemFlag.create({
    orgId, type: 'completion_variance', severity: 'warning', source: 'task_gate',
    audience: STOCK_ALARM_AUDIENCE, message,
    payload: { jobId, taskId, taskType, total, target, variance }, createdBy: 'system',
  })
  return true
}
