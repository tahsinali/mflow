import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import SystemFlag from '../models/SystemFlag'
import { evaluateTask, STOCK_ALARM_AUDIENCE } from './availability'

// Raises/resolves `task_blocked` SystemFlags for gated packing tasks that currently have zero material
// capacity (maxUnits <= 0 with units still owed) — i.e. the PHYSICAL pool can't make a single unit.
// evaluateTask reflects physical drawable stock only (no forward reservation for flour "committed" to
// other in-progress jobs — that reservation used to deadlock jobs sharing a variety pool), so this
// alarm fires on real shortage, not on concurrency. The `<= 0` (not `=== 0`) guard also catches any
// residual negative capacity. Deduped by payload.taskId; auto-resolves when a task regains capacity.
// The UI block state is derived live per-read; this is the supervisor alarm.

// W4: packer_box_and_carton is the merged fill/seal/carton card — the flour-draw step for new-graph
// jobs — so a flour-starved Pack card raises the supervisor alarm just as fill used to.
const GATED = ['packer_fill_pouches', 'packer_box_and_carton', 'packer_code_all_pouches']
const SOURCE = 'task_gate'

export async function syncBlockedTaskFlags(orgId: string): Promise<{ raised: number; resolved: number }> {
  const tasks = await Task.find({ orgId, taskType: { $in: GATED }, status: { $in: ['ready', 'in_progress'] } })
    .select('jobId taskType').lean()
  const jobIds = [...new Set(tasks.map(t => String(t.jobId)))]
  const jobs = jobIds.length
    ? await ProductionJob.find({ _id: { $in: jobIds } }).select('clientSku targetUnits grainVariety packSizeGrams productionMode shortId').lean()
    : []
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  const blockedTaskIds = new Set<string>()
  let raised = 0
  for (const t of tasks) {
    const job = jobById.get(String(t.jobId))
    if (!job) continue
    const a = await evaluateTask(orgId, {
      _id: job._id, clientSku: job.clientSku as string | null, targetUnits: job.targetUnits as number | null,
      grainVariety: job.grainVariety as string | null, packSizeGrams: job.packSizeGrams as number | null,
      productionMode: job.productionMode as string | null,
    }, t.taskType as string)
    if (a.maxUnits <= 0 && a.remaining > 0) {
      const taskId = String(t._id)
      blockedTaskIds.add(taskId)
      const shortNames = a.shortages.map(s => `${s.name} (need ${Math.round(s.required)}, have ${Math.round(s.onHand)})`).join(', ')
      const label = (job.shortId as string) || (job.clientSku as string) || 'job'
      const message = `Blocked: ${label} ${t.taskType} — out of ${shortNames || 'required material'}`
      const payload = { taskId, jobId: String(job._id), shortId: job.shortId ?? null, taskType: t.taskType, shortages: a.shortages }
      const existing = await SystemFlag.findOne({ orgId, type: 'task_blocked', status: 'open', source: SOURCE, 'payload.taskId': taskId })
      if (existing) {
        existing.set('message', message)
        existing.set('payload', payload)
        await existing.save()
      } else {
        await SystemFlag.create({
          orgId, type: 'task_blocked', severity: 'warning', source: SOURCE,
          audience: STOCK_ALARM_AUDIENCE, message, payload, createdBy: 'system',
        })
        raised++
      }
    }
  }

  // Resolve open task_blocked flags whose task is no longer blocked (or gone).
  const open = await SystemFlag.find({ orgId, type: 'task_blocked', status: 'open', source: SOURCE })
  let resolved = 0
  for (const f of open) {
    const taskId = String((f.get('payload') as { taskId?: string } | undefined)?.taskId)
    if (!blockedTaskIds.has(taskId)) {
      f.set('status', 'resolved')
      f.set('resolvedBy', 'system')
      f.set('resolvedAt', new Date())
      await f.save()
      resolved++
    }
  }
  return { raised, resolved }
}
