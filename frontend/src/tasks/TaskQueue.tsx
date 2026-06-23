import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import { TASK_DISPLAY } from './TaskCard'
import VarietyRunCard from './VarietyRunCard'
import CompletedRunCard from './CompletedRunCard'
import { groupByVariety, bucketOf, type VarietyRun } from './consolidation'
import { varietyStyle } from './varietyStyle'
import MillStatusBar from '../miller/MillStatusBar'
import LowStockBanner from '../stock/LowStockBanner'
import MillCheckWatcher from '../miller/MillCheckWatcher'
import type { Task as BaseTask } from './types'

// Local view extends the shared Task with queue-only sort fields (priority/readyAt).
type Task = BaseTask & {
  readyAt?: string
  jobId: (NonNullable<BaseTask['jobId']> & { priority?: string; rushClamped?: boolean }) | null
}

// Only these task types fold into a consolidated per-variety run. Everything else (a multi-role
// user's other-stage work) renders as a normal task card — so a dispatch/packing job of the same
// variety is never absorbed into a mill/sieve run.
const MILL_TYPES = new Set(['miller_milling'])
const SIEVE_TYPES = new Set([
  'siever_sieve_setup', 'siever_confirm_mesh_fitted', 'siever_clean_sieve_pre_run',
  'siever_sieve_run', 'siever_log_choker', 'siever_clean_sieve_post_run',
])

const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : ''

interface Waiting {
  jobId: string
  product: string
  jobStatus: string
  waitingForRole: string | null
  waitingForTask: string | null
}

const ROLE_LABELS: Record<string, string> = {
  plant_manager: 'Plant Manager',
  ops_manager: 'Ops Manager',
  quality_manager: 'Quality Manager',
  supervisor: 'Supervisor',
  inventory_manager: 'Inventory',
  miller: 'Miller',
  siever: 'Siever',
  packer: 'Packer',
  dispatcher: 'Dispatcher',
}

export default function TaskQueue() {
  const { user } = useAuth()
  const [tasks, setTasks] = useState<Task[]>([])
  const [waiting, setWaiting] = useState<Waiting[]>([])
  const [reopenable, setReopenable] = useState<Task[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchTasks = async () => {
    try {
      const [data, wait, reop] = await Promise.all([
        apiGet<Task[]>('/tasks/my'),
        apiGet<Waiting[]>('/tasks/waiting'),
        apiGet<Task[]>('/tasks/reopenable'),
      ])
      setTasks(data)
      setWaiting(wait)
      setReopenable(reop)
      setError(null)
    } catch (err) {
      console.error(err)
      setError('Failed to load tasks')
    } finally {
      setLoading(false)
    }
  }

  const reopen = async (id: string) => {
    try { await apiPost(`/tasks/${id}/reopen`, {}); fetchTasks() }
    catch (err) { console.error(err) }
  }

  // Fans the reopen across the consolidated run's lead + same-variety siblings.
  const reopenMerged = async (leadTaskId: string) => {
    try { await apiPost(`/tasks/${leadTaskId}/merged-reopen`, {}); fetchTasks() }
    catch (err) { console.error(err) }
  }

  useEffect(() => {
    fetchTasks()
    const interval = setInterval(fetchTasks, 30000)
    return () => clearInterval(interval)
  }, [])

  if (loading) return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <p className="text-gray-400">Loading tasks…</p>
    </div>
  )

  const CanWaitDivider = (
    <div className="flex items-center gap-2 pt-2 pb-1" key="divider-canwait">
      <div className="flex-1 border-t border-dashed border-gray-300" />
      <span className="text-[11px] font-bold uppercase tracking-wide text-gray-400">Can wait</span>
      <div className="flex-1 border-t border-dashed border-gray-300" />
    </div>
  )

  return (
    <div>
      <MillStatusBar />
      <MillCheckWatcher />
      {(user?.roles.includes('miller') || user?.roles.includes('siever')) && <LowStockBanner />}

      <div className="p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-500 uppercase tracking-wide">
          My Tasks ({tasks.length})
        </h2>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {error}
          </div>
        )}

        {(() => {
          const now = Date.now()
          const isMiller = !!user?.roles.includes('miller')
          const isSiever = !!user?.roles.includes('siever')

          // Consolidate ONLY the role-appropriate milling/sieving tasks into per-variety runs;
          // everything else (a multi-role user's other-stage work) stays as normal task cards.
          const millTasks = isMiller ? tasks.filter(t => MILL_TYPES.has(t.taskType)) : []
          const sieveTasks = isSiever ? tasks.filter(t => SIEVE_TYPES.has(t.taskType)) : []
          const consolidatedIds = new Set([...millTasks, ...sieveTasks].map(t => t._id))
          const regularTasks = tasks.filter(t => !consolidatedIds.has(t._id))

          const effDue = (t: Task) => {
            const d = t.dueDate ?? t.jobId?.deliveryDeadline ?? t.jobId?.expiryDate
            return d ? Date.parse(d) : Infinity
          }
          type Entry =
            | { kind: 'run'; sort: number; bucket: 'now' | 'later'; urgent: boolean; run: VarietyRun; role: 'miller' | 'siever' }
            | { kind: 'task'; sort: number; bucket: 'now' | 'later'; urgent: boolean; task: Task }
          const runBucket = (s: number): 'now' | 'later' => (s === Infinity ? 'later' : bucketOf(s, now))
          const entries: Entry[] = []
          for (const run of groupByVariety(millTasks)) entries.push({ kind: 'run', sort: run.soonestDeadline, bucket: runBucket(run.soonestDeadline), urgent: false, run, role: 'miller' })
          for (const run of groupByVariety(sieveTasks)) entries.push({ kind: 'run', sort: run.soonestDeadline, bucket: runBucket(run.soonestDeadline), urgent: false, run, role: 'siever' })
          for (const task of regularTasks) {
            const due = effDue(task)
            entries.push({ kind: 'task', sort: due, bucket: due === Infinity ? 'later' : bucketOf(due, now), urgent: task.jobId?.priority === 'urgent', task })
          }

          // Partition by SLA bucket FIRST (does this need doing today to meet the lead-time SLA?),
          // then sort within each bucket (urgent first, then soonest due). This guarantees nothing
          // due-today ever renders under the "Can wait" divider.
          const order = (a: Entry, b: Entry) => (a.urgent === b.urgent ? a.sort - b.sort : a.urgent ? -1 : 1)
          const nowEntries = entries.filter(e => e.bucket === 'now').sort(order)
          const laterEntries = entries.filter(e => e.bucket === 'later').sort(order)

          const out: ReactNode[] = []
          let prevJob: string | null = null
          const render = (e: Entry) => {
            if (e.kind === 'run') {
              prevJob = null
              // Key by the lead sub-step id (not just variety): when a sub-step completes and the
              // next one becomes lead, this mounts a FRESH card (clean animation state) while the
              // old one finishes its removal animation. Keying by variety alone reused the same
              // instance — leaving it stuck at phase:'removing' (invisible) for the next sub-step.
              out.push(<VarietyRunCard key={`${e.role}-${e.run.variety}-${e.run.leadTask._id}`} run={e.run} role={e.role} onComplete={fetchTasks} />)
              return
            }
            const task = e.task
            const showHeader = task.jobId && task.jobId._id !== prevJob
            prevJob = task.jobId?._id ?? null
            const deadline = task.jobId?.deliveryDeadline ?? task.jobId?.expiryDate
            out.push(
              <div key={task._id} className="space-y-3">
                {showHeader && (
                  <div className="flex items-center gap-2 pt-1">
                    <span className="text-xs font-semibold text-gray-600">{task.jobId?.skuShortLabel || task.jobId?.product}{task.jobId?.clientName ? ` ${task.jobId.clientName}` : ''}</span>
                    {task.jobId?.priority === 'urgent' && (
                      <span className="text-[10px] font-bold uppercase bg-red-100 text-red-700 rounded-full px-2 py-0.5">Urgent</span>
                    )}
                    {deadline && <span className="text-[11px] text-gray-400">· by {fmtDate(deadline)}</span>}
                  </div>
                )}
                <TaskCard task={task} onComplete={fetchTasks} />
              </div>,
            )
          }
          nowEntries.forEach(render)
          if (laterEntries.length) { out.push(CanWaitDivider); prevJob = null; laterEntries.forEach(render) }
          return out
        })()}

        {!error && reopenable.length > 0 && (
          <div className="space-y-2 pt-1">
            <p className="text-xs font-medium text-gray-400 uppercase tracking-wide">Completed — tap to reopen</p>
            {user?.roles.includes('miller') || user?.roles.includes('siever')
              ? groupByVariety(reopenable).map(run => (
                  <CompletedRunCard
                    key={run.variety}
                    run={run}
                    role={user.roles.includes('miller') ? 'miller' : 'siever'}
                    onReopen={() => reopenMerged(run.leadTask._id)}
                  />
                ))
              : reopenable.map(t => {
                  const rvs = varietyStyle(t.jobId?.grainVariety)
                  return (
                    <div key={t._id} className="flex justify-between items-center bg-white border border-gray-200 rounded-lg px-4 py-3">
                      <div>
                        <div className="flex items-center gap-2">
                          {t.jobId?.shortId && (
                            <span className="font-mono text-xs font-extrabold px-1.5 py-0.5 rounded" style={{ background: rvs.idBg, color: rvs.idText }}>{t.jobId.shortId}</span>
                          )}
                          <span className="text-xs text-gray-400">{t.jobId?.skuShortLabel || t.jobId?.product}{t.jobId?.clientName ? ` ${t.jobId.clientName}` : ''}</span>
                        </div>
                        <p className="text-sm font-medium text-gray-700">{TASK_DISPLAY[t.taskType] ?? t.taskType}</p>
                      </div>
                      <button onClick={() => reopen(t._id)} className="text-sm text-blue-600">Reopen</button>
                    </div>
                  )
                })}
          </div>
        )}

        {!error && waiting.map(w => (
          <div key={w.jobId} className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
            <p className="text-sm font-medium text-amber-800">
              {w.jobStatus === 'qc_hold'
                ? 'On quality hold'
                : `Waiting for ${ROLE_LABELS[w.waitingForRole ?? ''] ?? 'another team'}`}
            </p>
            <p className="text-xs text-amber-700/80 mt-0.5">
              {w.product} · your next step unlocks when they finish
            </p>
          </div>
        ))}

        {!error && tasks.length === 0 && waiting.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400">No tasks assigned</p>
            <p className="text-sm text-gray-300 mt-1">Check back soon</p>
          </div>
        )}
      </div>
    </div>
  )
}
