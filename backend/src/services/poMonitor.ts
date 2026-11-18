import { withoutVoid } from './voidPos'
import crypto from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import PackTally from '../models/PackTally'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { startOfTodayIST } from './poExpiry'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'
export interface TaskLite { status: string; dueDate?: Date | null }

const AT_RISK_DAYS = 2
const NOT_STARTED = ['locked', 'blocked', 'ready']

// Live per-unit packing tallies surfaced on the PO tracker. Each packing stage accumulates PackTally
// rows as work is recorded (without the task being marked done), so sum(count) by stage is the real
// in-progress produced figure — shown as "<count>/targetUnits", not just the packedUnits written when
// the final pack task completes.
const PACK_STAGE_LABELS: Record<string, string> = {
  packer_code_all_pouches: 'coded',
  packer_apply_labels: 'labelled',
  packer_fill_pouches: 'filled',
  packer_seal_pouches: 'sealed',
  packer_box_and_carton: 'packed',
}

export function classifyTask(t: TaskLite, now: Date = new Date()): 'overdue' | 'at_risk' | 'on_track' {
  if (!t.dueDate) return 'on_track'
  const due = new Date(t.dueDate).getTime()
  const sot = startOfTodayIST(now).getTime()
  if (t.status !== 'done' && due < sot) return 'overdue'
  if (NOT_STARTED.includes(t.status) && due < sot + AT_RISK_DAYS * 864e5) return 'at_risk'
  return 'on_track'
}

// Fulfilment inputs for the risk overlay — a job's shipped/owed state, not its task schedule.
export interface JobLite {
  status: string; packedUnits?: number | null; shortfallUnits?: number | null
  remainderJobId?: unknown; dispatchState?: string | null
}
export interface PoRiskContext { dispatchTargetDate?: Date | null; jobs?: JobLite[] }

const RISK_ORDER: Record<RiskLevel, number> = { on_track: 0, at_risk: 1, behind: 2 }
const worst = (a: RiskLevel, b: RiskLevel): RiskLevel => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b)

export function classifyPoRisk(tasks: TaskLite[], now: Date = new Date(), ctx: PoRiskContext = {}): RiskLevel {
  // 1) Schedule risk from task due dates.
  let level: RiskLevel = 'on_track'
  for (const t of tasks) {
    const f = classifyTask(t, now)
    if (f === 'overdue') { level = 'behind'; break }
    if (f === 'at_risk') level = 'at_risk'
  }

  // 2) Fulfilment overlay. Schedule alone misses a PO whose tasks are all done but whose ordered
  //    quantity hasn't shipped — a short job with no makeup spawned, or packed stock still undispatched.
  //    Escalate against the dispatch deadline so a past-due, unfulfilled PO can't read as "on track".
  const active = (ctx.jobs ?? []).filter(j => j.status !== 'cancelled')
  const owesMakeup = active.some(j => (Number(j.shortfallUnits) || 0) > 0 && !j.remainderJobId)
  const notShipped = active.some(j => j.dispatchState !== 'dispatched') // still-owed units: in production, packed-but-unshipped, or short
  if (owesMakeup || notShipped) {
    const sot = startOfTodayIST(now).getTime()
    const dd = ctx.dispatchTargetDate ? new Date(ctx.dispatchTargetDate).getTime() : null
    if (dd != null && dd < sot) level = worst(level, 'behind')                              // past dispatch date, still owed
    else if (dd != null && dd < sot + AT_RISK_DAYS * 864e5) level = worst(level, 'at_risk') // deadline within 2 days
    else if (owesMakeup) level = worst(level, 'at_risk')                                    // stalled short line, no plan to fulfil
  }
  return level
}

export function stateSignature(tasks: TaskLite[]): string {
  const norm = tasks.map(t => `${t.status}:${t.dueDate ? new Date(t.dueDate).getTime() : 0}`).sort().join('|')
  return crypto.createHash('sha1').update(norm).digest('hex')
}

export interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; dispatchTargetDate?: Date; riskLevel: RiskLevel
  jobs: Array<{ jobId: string; shortId: string | null; variety: string | null; status: string;
    skuLabel: string | null; packSizeGrams: number | null;
    targetUnits: number | null; packedUnits: number | null; shortfallUnits: number | null;
    hasRemainder: boolean;
    stageTallies: Array<{ taskType: string; label: string; count: number }>;
    currentTask: { taskType: string; status: string; since: Date | null } | null;
    tasks: Array<{ taskType: string; dueDate: Date | null; status: string; flag: string }> }>
  recommendation: any | null; recommendationStale: boolean
}

// #9: the job's current open step = the first not-done task in sequence order, plus when it opened
// (started > became ready > created) so the tracker can show how long it's been sitting.
export function pickCurrentTask(tasks: any[]): { taskType: string; status: string; since: Date | null } | null {
  const open = tasks
    .filter(t => t.get('status') !== 'done')
    .sort((a, b) => (Number(a.get('sequence')) || 0) - (Number(b.get('sequence')) || 0))
  if (!open.length) return null
  // Prefer an in-progress task as "current"; otherwise the earliest not-done (ready/locked/qc_hold).
  const t = open.find(x => x.get('status') === 'in_progress') ?? open[0]
  const since = (t.get('startedAt') as Date) ?? (t.get('readyAt') as Date) ?? (t.get('createdAt') as Date) ?? null
  return { taskType: t.get('taskType'), status: t.get('status'), since }
}

export async function buildMonitorRows(orgId: string, now: Date = new Date()): Promise<MonitorRow[]> {
  const pos = await withoutVoid(orgId, await PoDraft.find({ orgId, status: 'created' }))
  const rows: MonitorRow[] = []
  for (const po of pos) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }).select('grainVariety status shortId targetUnits packedUnits shortfallUnits remainderJobId dispatchState clientSku product packSizeGrams') : []
    // Skip a dead run: a 'created' PO whose jobs were ALL cancelled (e.g. a superseded duplicate) isn't
    // live production — showing it on the tracker (green, past-due) is just noise.
    if (jobIds.length > 0 && jobs.every(j => j.get('status') === 'cancelled')) continue
    // SKU short label (e.g. "NOICE Sharbati") for the tracker, preferred over the bare grain variety.
    const skus = [...new Set(jobs.map(j => j.get('clientSku') as string).filter(Boolean))]
    const skuMaps = skus.length ? await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel') : []
    const labelBySku = new Map<string, string>()
    for (const m of skuMaps) { const s = m.get('shortLabel'); if (s) labelBySku.set(m.get('clientSku') as string, s as string) }
    const tasksByJob = new Map<string, any[]>()
    const allTasks: TaskLite[] = []
    for (const job of jobs) {
      const ts = await Task.find({ jobId: job._id }).select('taskType dueDate status sequence readyAt startedAt createdAt')
      tasksByJob.set(String(job._id), ts)
      for (const t of ts) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
    }
    // Live packing tallies per job: sum(PackTally.count) grouped by stage. One aggregate for the PO's
    // jobs, so the tracker can show in-progress produced units before the final pack task completes.
    const packAgg = jobs.length ? await PackTally.aggregate([
      { $match: { jobId: { $in: jobs.map(j => j._id) } } },
      { $group: { _id: { jobId: '$jobId', taskType: '$taskType' }, count: { $sum: '$count' } } },
    ]) : []
    const tallyByJob = new Map<string, Map<string, number>>()
    for (const r of packAgg) {
      const jid = String(r._id.jobId)
      if (!tallyByJob.has(jid)) tallyByJob.set(jid, new Map())
      tallyByJob.get(jid)!.set(r._id.taskType as string, Number(r.count) || 0)
    }
    const sig = stateSignature(allTasks)
    const rec = po.get('recommendation')
    const hasRec = !!(rec && rec.generatedAt)
    rows.push({
      _id: String(po._id), poNumber: po.get('poNumber') ?? undefined, clientName: po.get('clientName') ?? undefined,
      dispatchTargetDate: po.get('dispatchTargetDate') ?? undefined,
      riskLevel: classifyPoRisk(allTasks, now, {
        dispatchTargetDate: po.get('dispatchTargetDate'),
        jobs: jobs.map(j => ({
          status: j.get('status'), packedUnits: j.get('packedUnits'), shortfallUnits: j.get('shortfallUnits'),
          remainderJobId: j.get('remainderJobId'), dispatchState: j.get('dispatchState'),
        })),
      }),
      jobs: jobs.map(job => ({
        jobId: String(job._id), shortId: (job.get('shortId') as string | null) ?? null,
        variety: (job.get('grainVariety') as string | null) ?? null, status: job.get('status'),
        skuLabel: labelBySku.get(job.get('clientSku') as string) ?? (job.get('product') as string | null) ?? null,
        packSizeGrams: (job.get('packSizeGrams') as number | null) ?? null,
        targetUnits: (job.get('targetUnits') as number | null) ?? null,
        packedUnits: (job.get('packedUnits') as number | null) ?? null,
        shortfallUnits: (job.get('shortfallUnits') as number | null) ?? null,
        hasRemainder: !!job.get('remainderJobId'),
        // Packing stages present on this job (in sequence), each with its live summed count. The
        // conditional label stage is naturally absent when the job has no such task. Only surfaced
        // once packing has begun (any stage has a count), so jobs still milling stay uncluttered.
        stageTallies: (() => {
          const jt = tallyByJob.get(String(job._id)) ?? new Map<string, number>()
          const stages = (tasksByJob.get(String(job._id)) ?? [])
            .filter(t => PACK_STAGE_LABELS[t.get('taskType') as string])
            .sort((a, b) => (Number(a.get('sequence')) || 0) - (Number(b.get('sequence')) || 0))
            .map(t => ({
              taskType: t.get('taskType') as string,
              label: PACK_STAGE_LABELS[t.get('taskType') as string],
              count: jt.get(t.get('taskType') as string) ?? 0,
            }))
          return stages.some(s => s.count > 0) ? stages : []
        })(),
        currentTask: pickCurrentTask(tasksByJob.get(String(job._id)) ?? []),
        tasks: (tasksByJob.get(String(job._id)) ?? []).map(t => ({
          taskType: t.get('taskType'), dueDate: (t.get('dueDate') as Date) ?? null, status: t.get('status'),
          flag: classifyTask({ status: t.get('status'), dueDate: t.get('dueDate') }, now),
        })),
      })),
      recommendation: hasRec ? rec : null,
      recommendationStale: hasRec && rec.stateSignature !== sig,
    })
  }
  // Sort by what's shipping first: soonest dispatch date, then most-at-risk within the same date.
  // Undated POs sort last. Mirrors how the user scans the page ("what ships next, am I good there?").
  const order: Record<RiskLevel, number> = { behind: 0, at_risk: 1, on_track: 2 }
  return rows.sort((x, y) => {
    const dx = x.dispatchTargetDate ? new Date(x.dispatchTargetDate).getTime() : Infinity
    const dy = y.dispatchTargetDate ? new Date(y.dispatchTargetDate).getTime() : Infinity
    if (dx !== dy) return dx - dy
    return order[x.riskLevel] - order[y.riskLevel]
  })
}

export interface RecResult { riskLevel: RiskLevel; summary: string; actions: { text: string; urgency: string }[] }

function buildSnapshot(po: any, jobs: any[], tasksByJob: Map<string, any[]>, risk: RiskLevel, now: Date) {
  return {
    poNumber: po.get('poNumber'), dispatchBy: po.get('dispatchTargetDate'), today: now.toISOString(), riskLevel: risk,
    jobs: jobs.map(j => ({
      variety: j.get('grainVariety'), status: j.get('status'),
      tasks: (tasksByJob.get(String(j._id)) ?? []).map((t: any) => ({
        stage: t.get('taskType'), status: t.get('status'), dueDate: t.get('dueDate'),
        assignedTo: t.get('assignedToName') ?? null,
      })),
    })),
  }
}

// On-demand LLM advice for one PO; caches the result on the PO. Degrades to deterministic risk
// + empty actions when no ANTHROPIC_API_KEY or on any LLM/parse error (never throws to caller
// except not_found).
export async function recommendForPo(orgId: string, poId: string, now: Date = new Date()): Promise<RecResult> {
  const po = await PoDraft.findOne({ _id: poId, orgId })
  if (!po) throw new Error('not_found')
  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }).select('grainVariety status packedUnits shortfallUnits remainderJobId dispatchState') : []
  const tasksByJob = new Map<string, any[]>()
  const allTasks: TaskLite[] = []
  for (const job of jobs) {
    const ts = await Task.find({ jobId: job._id }).select('taskType dueDate status assignedToName')
    tasksByJob.set(String(job._id), ts)
    for (const t of ts) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
  }
  const sig = stateSignature(allTasks)
  const risk = classifyPoRisk(allTasks, now, {
    dispatchTargetDate: po.get('dispatchTargetDate'),
    jobs: jobs.map(j => ({
      status: j.get('status'), packedUnits: j.get('packedUnits'), shortfallUnits: j.get('shortfallUnits'),
      remainderJobId: j.get('remainderJobId'), dispatchState: j.get('dispatchState'),
    })),
  })

  let result: RecResult = { riskLevel: risk, summary: 'LLM advice unavailable — showing schedule risk only.', actions: [] }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (apiKey) {
    const snapshot = buildSnapshot(po, jobs, tasksByJob, risk, now)
    const prompt = `You are a flour-mill production planner. Given a purchase order's jobs and their backward-scheduled tasks (dueDate = stage deadline), recommend concrete actions to dispatch the PO on time.
Return ONLY JSON: {"riskLevel":"on_track|at_risk|behind","summary":"<=140 chars","actions":[{"text":"<imperative action>","urgency":"high|medium|low"}]}.
Keep actions specific (name the stage/variety; expedite or reassign). PO:
${JSON.stringify(snapshot)}`
    try {
      const client = new Anthropic({ apiKey })
      const resp = await client.messages.create({ model: 'claude-haiku-4-5', max_tokens: 500, messages: [{ role: 'user', content: prompt }] })
      const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
      const lvl: RiskLevel = ['on_track', 'at_risk', 'behind'].includes(json.riskLevel) ? json.riskLevel : risk
      const actions = Array.isArray(json.actions)
        ? json.actions.filter((a: any) => a && typeof a.text === 'string').map((a: any) => ({
            text: String(a.text), urgency: ['high', 'medium', 'low'].includes(a.urgency) ? a.urgency : 'medium',
          }))
        : []
      result = { riskLevel: lvl, summary: (typeof json.summary === 'string' ? json.summary : '').slice(0, 200) || `Schedule risk: ${risk}.`, actions }
    } catch (e) {
      console.error('[po recommend] LLM failed, degrading', e)
    }
  }
  po.set('recommendation', { generatedAt: now, stateSignature: sig, ...result })
  await po.save()
  return result
}
