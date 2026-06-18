import crypto from 'crypto'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import { startOfTodayIST } from './poExpiry'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'
export interface TaskLite { status: string; dueDate?: Date | null }

const AT_RISK_DAYS = 2
const NOT_STARTED = ['locked', 'blocked', 'ready']

export function classifyTask(t: TaskLite, now: Date = new Date()): 'overdue' | 'at_risk' | 'on_track' {
  if (!t.dueDate) return 'on_track'
  const due = new Date(t.dueDate).getTime()
  const sot = startOfTodayIST(now).getTime()
  if (t.status !== 'done' && due < sot) return 'overdue'
  if (NOT_STARTED.includes(t.status) && due < sot + AT_RISK_DAYS * 864e5) return 'at_risk'
  return 'on_track'
}

export function classifyPoRisk(tasks: TaskLite[], now: Date = new Date()): RiskLevel {
  let atRisk = false
  for (const t of tasks) {
    const f = classifyTask(t, now)
    if (f === 'overdue') return 'behind'
    if (f === 'at_risk') atRisk = true
  }
  return atRisk ? 'at_risk' : 'on_track'
}

export function stateSignature(tasks: TaskLite[]): string {
  const norm = tasks.map(t => `${t.status}:${t.dueDate ? new Date(t.dueDate).getTime() : 0}`).sort().join('|')
  return crypto.createHash('sha1').update(norm).digest('hex')
}

export interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; poExpiryDate?: Date; riskLevel: RiskLevel
  jobs: Array<{ jobId: string; variety: string | null; status: string;
    tasks: Array<{ taskType: string; dueDate: Date | null; status: string; flag: string }> }>
  recommendation: any | null; recommendationStale: boolean
}

export async function buildMonitorRows(orgId: string, now: Date = new Date()): Promise<MonitorRow[]> {
  const pos = await PoDraft.find({ orgId, status: 'created' })
  const rows: MonitorRow[] = []
  for (const po of pos) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }).select('grainVariety status') : []
    const tasksByJob = new Map<string, any[]>()
    const allTasks: TaskLite[] = []
    for (const job of jobs) {
      const ts = await Task.find({ jobId: job._id }).select('taskType dueDate status')
      tasksByJob.set(String(job._id), ts)
      for (const t of ts) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
    }
    const sig = stateSignature(allTasks)
    const rec = po.get('recommendation')
    const hasRec = !!(rec && rec.generatedAt)
    rows.push({
      _id: String(po._id), poNumber: po.get('poNumber') ?? undefined, clientName: po.get('clientName') ?? undefined,
      poExpiryDate: po.get('poExpiryDate') ?? undefined, riskLevel: classifyPoRisk(allTasks, now),
      jobs: jobs.map(job => ({
        jobId: String(job._id), variety: (job.get('grainVariety') as string | null) ?? null, status: job.get('status'),
        tasks: (tasksByJob.get(String(job._id)) ?? []).map(t => ({
          taskType: t.get('taskType'), dueDate: (t.get('dueDate') as Date) ?? null, status: t.get('status'),
          flag: classifyTask({ status: t.get('status'), dueDate: t.get('dueDate') }, now),
        })),
      })),
      recommendation: hasRec ? rec : null,
      recommendationStale: hasRec && rec.stateSignature !== sig,
    })
  }
  const order: Record<RiskLevel, number> = { behind: 0, at_risk: 1, on_track: 2 }
  return rows.sort((x, y) => order[x.riskLevel] - order[y.riskLevel])
}
