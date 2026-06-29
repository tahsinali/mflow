import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import VarietyRunCard from './VarietyRunCard'
import CompletedRunCard from './CompletedRunCard'
import IncomingRibbon from './IncomingRibbon'
import { groupByVariety } from './consolidation'
import MillStatusBar from '../miller/MillStatusBar'
import LowStockBanner from '../stock/LowStockBanner'
import MillCheckWatcher from '../miller/MillCheckWatcher'
import type { Task as BaseTask } from './types'

// Local view extends the shared Task with queue-only sort fields (priority/readyAt).
type Task = BaseTask & {
  readyAt?: string
  jobId: (NonNullable<BaseTask['jobId']> & { priority?: string; rushClamped?: boolean }) | null
}

// Only these task types fold into a consolidated per-variety run (miller/siever). Everything else
// renders as a normal card — and only normal cards participate in the ribbon / frozen-order model.
const MILL_TYPES = new Set(['miller_milling'])
const GATED_PACKING = new Set(['packer_fill_pouches', 'packer_code_all_pouches'])
const SIEVE_TYPES = new Set([
  'siever_sieve_setup',
  'siever_sieve_run', 'siever_log_choker', 'siever_clean_sieve_post_run',
])

export default function TaskQueue() {
  const { user } = useAuth()
  const [tasks, setTasks] = useState<Task[]>([])
  const [reopenable, setReopenable] = useState<Task[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Org's consolidated-run horizon (settings.runHorizonDays) — how many days of upcoming orders fold
  // into the miller/siever "to do now" run card. Fetched once; defaults to 3 until it loads.
  const [runHorizon, setRunHorizon] = useState(3)
  // Live material availability for gated packing tasks → 0-capacity ones drop into "Waiting on materials".
  type Avail = { blocked: boolean; maxUnits: number; remaining: number; shortages: { name: string }[] }
  const [availability, setAvailability] = useState<Record<string, Avail>>({})
  const [showWaiting, setShowWaiting] = useState(false)
  // Count of cards mid-completion-animation; the 30s poll pauses while > 0 so a refetch can't drop a
  // dwelling card before its ~3s "Task Completed" message finishes.
  const completingRef = useRef(0)
  const onCompletingChange = (delta: number) => { completingRef.current += delta }

  // WS-6 21d — fresh-arrival tracking. A regular task is "fresh" (shown as a top ribbon, not a card)
  // until the worker opens it. `seen` is persisted per user so a reload doesn't re-ribbon everything,
  // and a one-time baseline marks whatever's already in the queue as seen on first ever load.
  const STORAGE_KEY = `mflow.taskseen.${user?.uid ?? 'anon'}`
  // Map of taskId → the readyAt (ms) the worker has acknowledged. A task is "fresh" (ribbon) when its
  // current readyAt is NEWER than that — so a brand-new task OR a re-released one (release bumps readyAt)
  // both surface, while a task already acknowledged at its current readyAt stays a normal card.
  const [seen, setSeen] = useState<Map<string, number>>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
      if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
        return new Map(Object.entries(parsed).map(([k, v]) => [k, Number(v)]))
      }
    } catch { /* ignore */ }
    return new Map() // empty (incl. legacy array format) → the baseline below re-seeds it
  })
  const persistSeen = (m: Map<string, number>) => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(m))) } catch { /* ignore */ } }
  const readyMs = (t: Task) => (t.readyAt ? Date.parse(t.readyAt) : 0)
  const baselined = useRef(false)
  // Frozen display order for the main (non-fresh) regular cards — never re-sorted on a poll. Opened
  // ribbons prepend (worker just engaged them); first-load cards append in due order.
  const [order, setOrder] = useState<string[]>([])
  const openedRef = useRef<string[]>([])
  const [expandId, setExpandId] = useState<string | null>(null)

  const fetchTasks = async () => {
    try {
      const [data, reop] = await Promise.all([
        apiGet<Task[]>('/tasks/my'),
        apiGet<Task[]>('/tasks/reopenable'),
      ])
      setTasks(data)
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
  const reopenMerged = async (leadTaskId: string) => {
    try { await apiPost(`/tasks/${leadTaskId}/merged-reopen`, {}); fetchTasks() }
    catch (err) { console.error(err) }
  }

  // Refresh capacity for the visible gated tasks whenever the task list changes (and on each poll).
  useEffect(() => {
    const ids = tasks.filter(t => GATED_PACKING.has(t.taskType)).map(t => t._id)
    if (!ids.length) { setAvailability({}); return }
    apiGet<Record<string, Avail>>(`/tasks/availability?taskIds=${ids.join(',')}`).then(setAvailability).catch(() => {})
  }, [tasks]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetchTasks()
    apiGet<{ runHorizonDays: number }>('/org/run-config').then(c => setRunHorizon(c.runHorizonDays)).catch(() => {})
    const interval = setInterval(() => { if (completingRef.current === 0) fetchTasks() }, 30000)
    return () => clearInterval(interval)
  }, [])

  // ---- categorize ----
  const isMiller = !!user?.roles.includes('miller')
  const isSiever = !!user?.roles.includes('siever')
  const millTasks = isMiller ? tasks.filter(t => MILL_TYPES.has(t.taskType)) : []
  const sieveTasks = isSiever ? tasks.filter(t => SIEVE_TYPES.has(t.taskType)) : []
  const consolidatedIds = new Set([...millTasks, ...sieveTasks].map(t => t._id))
  // 0-capacity gated tasks leave the active lane for the collapsed "Waiting on materials" section.
  const blockedIds = new Set(Object.keys(availability).filter(id => availability[id]?.blocked))
  const waitingTasks = tasks.filter(t => blockedIds.has(t._id))
  const regularTasks = tasks.filter(t => !consolidatedIds.has(t._id) && !blockedIds.has(t._id))
  const isFresh = (t: Task) => t.status === 'ready' && readyMs(t) > (seen.get(t._id) ?? -Infinity)
  const freshTasks = regularTasks.filter(isFresh)
  const mainRegular = regularTasks.filter(t => !isFresh(t))
  const effDue = (t: Task) => {
    const d = t.dueDate ?? t.jobId?.deliveryDeadline ?? t.jobId?.expiryDate
    return d ? Date.parse(d) : Infinity
  }

  // One-time baseline: don't ribbon the whole queue the first time this worker ever loads it.
  useEffect(() => {
    if (loading || baselined.current) return
    baselined.current = true
    setSeen(prev => {
      if (prev.size > 0) return prev
      const base = new Map<string, number>()
      for (const t of regularTasks) if (t.status === 'ready') base.set(t._id, readyMs(t))
      persistSeen(base)
      return base
    })
  }, [loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Reconcile the frozen order: keep existing positions, prepend just-opened ribbons, append the rest
  // (initial load) in due order. Runs on every task/seen change but never reorders kept cards.
  useEffect(() => {
    // Server provides a per-task `rank` (skill affinity → urgency → sequence). Fall back to due date
    // for any task missing a rank (legacy / non-/my sources).
    const rankById = new Map(mainRegular.map(t => [t._id, t.rank ?? effDue(t)]))
    const mainIds = mainRegular.map(t => t._id)
    setOrder(prev => {
      const kept = prev.filter(id => mainIds.includes(id))
      const added = mainIds.filter(id => !kept.includes(id))
      const opened = openedRef.current.filter(id => added.includes(id))
      const rest = added.filter(id => !opened.includes(id)).sort((a, b) => (rankById.get(a)! - rankById.get(b)!))
      return [...opened, ...kept, ...rest]
    })
  }, [tasks, seen]) // eslint-disable-line react-hooks/exhaustive-deps

  const openRibbon = (t: Task) => {
    openedRef.current = [t._id, ...openedRef.current.filter(id => id !== t._id)]
    setExpandId(t._id)
    setSeen(prev => { const n = new Map(prev); n.set(t._id, readyMs(t)); persistSeen(n); return n })
  }

  if (loading) return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <p className="text-gray-400">Loading tasks…</p>
    </div>
  )

  // #3: `strong` gives a section (Completed) a more pronounced separation — solid blue rule + chip.
  const divider = (label: string, strong = false) => (
    <div className={`flex items-center gap-2 ${strong ? 'pt-4 pb-2' : 'pt-2 pb-1'}`} key={`divider-${label}`}>
      <div className={`flex-1 border-t ${strong ? 'border-solid border-blue-300' : 'border-dashed border-gray-300'}`} />
      <span className={`text-[11px] font-bold uppercase tracking-wide ${strong ? 'text-blue-700 bg-blue-100 px-2 py-0.5 rounded-full' : 'text-gray-400'}`}>{label}</span>
      <div className={`flex-1 border-t ${strong ? 'border-solid border-blue-300' : 'border-dashed border-gray-300'}`} />
    </div>
  )

  // Ordered main cards: those in the frozen order first, then any not yet folded in (effect lag).
  const byId = new Map(mainRegular.map(t => [t._id, t]))
  const orderedMain = order.map(id => byId.get(id)).filter((t): t is Task => !!t)
  const orderedSet = new Set(orderedMain.map(t => t._id))
  const mainCards = [...orderedMain, ...mainRegular.filter(t => !orderedSet.has(t._id))]

  // Consolidated runs (miller/siever) keep their own handling, sorted by soonest deadline.
  const runEntries = [
    ...groupByVariety(millTasks, runHorizon).map(run => ({ sort: run.soonestDeadline, run, role: 'miller' as const })),
    ...groupByVariety(sieveTasks, runHorizon).map(run => ({ sort: run.soonestDeadline, run, role: 'siever' as const })),
  ].sort((a, b) => a.sort - b.sort)

  const isRunUser = isMiller || isSiever

  return (
    <div>
      <MillStatusBar />
      <MillCheckWatcher />
      {isRunUser && <LowStockBanner />}

      <div className="p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-500 uppercase tracking-wide">
          My Tasks ({tasks.length})
        </h2>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>
        )}

        {/* Reserved incoming slot — holds height even when empty, so a ribbon dropping in shifts nothing. */}
        <div className="space-y-2 min-h-[2.5rem]">
          {freshTasks.length === 0
            ? <p className="text-[11px] text-gray-300 text-center py-2.5">New tasks appear here</p>
            : freshTasks.map(t => <IncomingRibbon key={t._id} task={t} onOpen={() => openRibbon(t)} onQuickDone={fetchTasks} />)}
        </div>

        {/* Consolidated miller/siever runs */}
        {runEntries.map(e => (
          <VarietyRunCard key={`${e.role}-${e.run.variety}-${e.run.leadTask._id}`} run={e.run} role={e.role} onComplete={fetchTasks} />
        ))}

        {/* Waiting on materials — 0-capacity gated tasks, surfaced as a top-of-stack alert (above main cards). */}
        {waitingTasks.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50">
            <button onClick={() => setShowWaiting(s => !s)}
              className="w-full flex items-center justify-between px-3 py-2 text-sm font-medium text-amber-800">
              <span>⏳ Waiting on materials ({waitingTasks.length})</span>
              <span className="text-xs">{showWaiting ? '▲ hide' : '▼ show'}</span>
            </button>
            {showWaiting && (
              <div className="px-3 pb-3 space-y-2">
                {waitingTasks.map(t => (
                  <div key={t._id} className="rounded-lg bg-white border border-amber-200 px-3 py-2">
                    <p className="text-sm font-medium text-gray-900">{t.jobId?.shortId ? `${t.jobId.shortId} · ` : ''}{t.jobId?.skuShortLabel || t.jobId?.product}</p>
                    <p className="text-xs text-amber-700 mt-0.5">
                      Blocked — out of {(availability[t._id]?.shortages ?? []).map(s => s.name).join(', ') || 'required material'}. Stock it to clear.
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Main regular cards — frozen order, grouped by job. */}
        {mainCards.map((task, i) => {
          const showHeader = task.jobId && task.jobId._id !== mainCards[i - 1]?.jobId?._id
          return (
            <div key={task._id} className="space-y-3">
              {showHeader && (
                <div className="flex items-center gap-2 pt-1">
                  <span className="text-xs font-semibold text-gray-600">{task.jobId?.skuShortLabel || task.jobId?.product}</span>
                  {task.jobId?.priority === 'urgent' && (
                    <span className="text-[10px] font-bold uppercase bg-red-100 text-red-700 rounded-full px-2 py-0.5">Urgent</span>
                  )}
                </div>
              )}
              <TaskCard task={task} onComplete={fetchTasks} onCompletingChange={onCompletingChange} initialExpanded={expandId === task._id} />
            </div>
          )
        })}

        {!error && reopenable.length > 0 && (
          <div className="space-y-3 pt-1">
            {divider('Completed', true)}
            {/* Completed runs are labelled by their own TASK TYPE, not the viewer's roles — a
                multi-role user (e.g. miller+siever) must see "Mill run" vs "Sieve run" correctly,
                and their completed packer/QM tasks render as normal individual cards, not run-cards. */}
            {groupByVariety(reopenable.filter(t => MILL_TYPES.has(t.taskType)), runHorizon).map(run => (
              <CompletedRunCard key={`mill-${run.variety}`} run={run} role="miller"
                onReopen={() => reopenMerged(run.leadTask._id)} />
            ))}
            {groupByVariety(reopenable.filter(t => SIEVE_TYPES.has(t.taskType)), runHorizon).map(run => (
              <CompletedRunCard key={`sieve-${run.variety}`} run={run} role="siever"
                onReopen={() => reopenMerged(run.leadTask._id)} />
            ))}
            {reopenable.filter(t => !MILL_TYPES.has(t.taskType) && !SIEVE_TYPES.has(t.taskType)).map(t => (
              <TaskCard key={t._id} task={t} reopenable
                onReopen={t.canReopen === false ? undefined : () => reopen(t._id)} onComplete={fetchTasks} />
            ))}
          </div>
        )}

        {!error && tasks.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400">No tasks assigned</p>
            <p className="text-sm text-gray-300 mt-1">Check back soon</p>
          </div>
        )}
      </div>
    </div>
  )
}
