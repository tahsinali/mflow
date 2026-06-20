import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import { TASK_DISPLAY } from './TaskCard'
import VarietyRunCard from './VarietyRunCard'
import CompletedRunCard from './CompletedRunCard'
import { groupByVariety, bucketOf } from './consolidation'
import { varietyStyle } from './varietyStyle'
import MillStatusBar from '../miller/MillStatusBar'
import LowStockBanner from '../stock/LowStockBanner'
import MillCheckWatcher from '../miller/MillCheckWatcher'
import Logo from '../components/Logo'
import type { Task as BaseTask } from './types'

// Local view extends the shared Task with queue-only sort fields (priority/readyAt).
type Task = BaseTask & {
  readyAt?: string
  jobId: (NonNullable<BaseTask['jobId']> & { priority?: string; rushClamped?: boolean }) | null
}

const PRIORITY_RANK: Record<string, number> = { urgent: 0, normal: 1, low: 2 }
const ts = (d?: string) => (d ? Date.parse(d) : Infinity)

// Urgency order across jobs: priority → rush-clamped → stage due date (fallback deadline/expiry) →
// longest waiting → step. Job-level keys tie, so a job's tasks stay contiguous within the order.
function byUrgency(a: Task, b: Task): number {
  const pa = PRIORITY_RANK[a.jobId?.priority ?? 'normal'] ?? 1
  const pb = PRIORITY_RANK[b.jobId?.priority ?? 'normal'] ?? 1
  if (pa !== pb) return pa - pb
  // Rush-clamped jobs surface above non-rush at the same priority.
  const rra = a.jobId?.rushClamped ? 0 : 1
  const rrb = b.jobId?.rushClamped ? 0 : 1
  if (rra !== rrb) return rra - rrb
  const da = ts(a.dueDate ?? a.jobId?.deliveryDeadline ?? a.jobId?.expiryDate)
  const db = ts(b.dueDate ?? b.jobId?.deliveryDeadline ?? b.jobId?.expiryDate)
  if (da !== db) return da - db
  const ra = ts(a.readyAt), rb = ts(b.readyAt)
  if (ra !== rb) return ra - rb
  return a.sequence - b.sequence
}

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
  const { user, logout } = useAuth()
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
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white border-b px-4 py-3 flex items-center justify-between sticky top-0">
        <div>
          <Logo className="h-6 mb-0.5 brightness-0" />
          <p className="font-semibold text-gray-900">{user?.displayName}</p>
        </div>
        <div className="flex items-center gap-2">
          {['plant_manager', 'quality_manager'].some(r => user?.roles.includes(r as any)) && (
            <a href="/config" className="text-sm text-blue-600 mr-3">Config</a>
          )}
          {['supervisor', 'inventory_manager'].some(r => user?.roles.includes(r as any)) && (
            <a href="/materials" className="text-sm text-blue-600 mr-3">Materials</a>
          )}
          <button onClick={logout} className="text-sm text-gray-400">Sign out</button>
        </div>
      </div>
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

        {user?.roles.includes('miller') || user?.roles.includes('siever')
          ? (() => {
              const now = Date.now()
              const runs = groupByVariety(tasks)
              const out: ReactNode[] = []
              let dividerShown = false
              runs.forEach((run, i) => {
                const bucket = run.soonestDeadline === Infinity ? 'later' : bucketOf(run.soonestDeadline, now)
                if (bucket === 'later' && !dividerShown && i > 0) { out.push(CanWaitDivider); dividerShown = true }
                out.push(<VarietyRunCard key={run.variety} run={run} role={user.roles.includes('miller') ? 'miller' : 'siever'} onComplete={fetchTasks} />)
              })
              return out
            })()
          : (() => {
              const now = Date.now()
              const sorted = [...tasks].sort(byUrgency)
              const effDue = (t: typeof sorted[number]) => {
                const d = t.dueDate ?? t.jobId?.deliveryDeadline ?? t.jobId?.expiryDate
                return d ? Date.parse(d) : Infinity
              }
              const out: ReactNode[] = []
              let dividerShown = false
              sorted.forEach((task, i) => {
                const due = effDue(task)
                const bucket = due === Infinity ? 'later' : bucketOf(due, now)
                if (bucket === 'later' && !dividerShown && i > 0) { out.push(CanWaitDivider); dividerShown = true }
                const prevJob = i > 0 ? sorted[i - 1].jobId?._id : null
                const showHeader = task.jobId && task.jobId._id !== prevJob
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
              })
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
