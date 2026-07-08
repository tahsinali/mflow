import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import VarietyRunCard from './VarietyRunCard'
import RunRibbon from './RunRibbon'
import CompletedRunCard from './CompletedRunCard'
import IncomingRibbon from './IncomingRibbon'
import { groupByVariety } from './consolidation'
import MillStatusBar from '../miller/MillStatusBar'
import LowStockBanner from '../stock/LowStockBanner'
import MillCheckWatcher from '../miller/MillCheckWatcher'
import type { Task as BaseTask, TaskAvailability } from './types'

// Local view extends the shared Task with queue-only sort fields (priority/readyAt).
type Task = BaseTask & {
  readyAt?: string
  startedAt?: string
  jobId: (NonNullable<BaseTask['jobId']> & { priority?: string; rushClamped?: boolean }) | null
}

// Only these task types fold into a consolidated per-variety run (miller/siever). Everything else
// renders as an individual card/ribbon.
const MILL_TYPES = new Set(['miller_milling'])
// Task types whose live material availability is fetched — drives the advisory shortage warning AND
// the done/target progress on the card (remaining = target − tallied). Includes the count-based pack
// steps (Apply Stickers has no material gate, but the probe still gives it its running count).
const GATED_PACKING = new Set(['packer_fill_pouches', 'packer_box_and_carton', 'packer_code_all_pouches', 'packer_apply_labels', 'blender_blend_mix'])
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
  const [claimErr, setClaimErr] = useState<string | null>(null)
  // Org's consolidated-run horizon (settings.runHorizonDays). Fetched once; defaults to 3 until loaded.
  const [runHorizon, setRunHorizon] = useState(3)
  // Live material availability for gated packing tasks. Advisory only — a shortage is an amber warning
  // on the card, never a block.
  const [availability, setAvailability] = useState<Record<string, TaskAvailability>>({})
  // Count of cards mid-completion-animation; the 30s poll pauses while > 0 so a refetch can't drop a
  // dwelling card before its "Task Completed" message finishes.
  const completingRef = useRef(0)
  const onCompletingChange = (delta: number) => { completingRef.current += delta }
  // The just-claimed task opens expanded in "Your Tasks" so the worker can act immediately.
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

  // Claim a task straight from the Available ribbon: tapping it starts the task (atomic + skill-gated
  // server-side), moving it into "Your Tasks". A race (someone else just took it) or a missing skill
  // surfaces as a message and the ribbon refreshes rather than claiming.
  const claimTask = async (t: Task) => {
    setClaimErr(null)
    try {
      await apiPost(`/tasks/${t._id}/start`, {})
      setExpandId(t._id)
      await fetchTasks()
    } catch (err) {
      let code = ''
      try { code = JSON.parse((err as Error).message)?.error ?? '' } catch { /* non-JSON */ }
      setClaimErr(
        code === 'skill_required' ? 'You don’t have the skill for this task — ask a manager to assign it.'
          : code === 'Role mismatch' ? 'This task isn’t for your role.'
          : 'Someone else may have just taken this — refreshing.',
      )
      fetchTasks()
    }
  }

  // Claim a whole consolidated run straight from its Available ribbon (merged-start fans the claim
  // across the run's near-horizon sibling jobs). It then expands into the full run card under Your Tasks.
  const claimRun = async (leadTaskId: string, snapshotJobIds: string[]) => {
    setClaimErr(null)
    try {
      await apiPost(`/tasks/${leadTaskId}/merged-start`, { snapshotJobIds })
      await fetchTasks()
    } catch (err) {
      let code = ''
      try { code = JSON.parse((err as Error).message)?.error ?? '' } catch { /* non-JSON */ }
      setClaimErr(code === 'skill_required' ? 'You don’t have the skill for this run — ask a manager.'
        : 'Someone else may have just taken this — refreshing.')
      fetchTasks()
    }
  }

  const releaseTask = async (id: string) => {
    try { await apiPost(`/tasks/${id}/release`, {}); fetchTasks() }
    catch (err) { console.error(err) }
  }
  const releaseRun = async (leadTaskId: string) => {
    try { await apiPost(`/tasks/${leadTaskId}/merged-release`, {}); fetchTasks() }
    catch (err) { console.error(err) }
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
    apiGet<Record<string, TaskAvailability>>(`/tasks/availability?taskIds=${ids.join(',')}`).then(setAvailability).catch(() => {})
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
  const regularTasks = tasks.filter(t => !consolidatedIds.has(t._id))
  // Three states → three sections. /my only returns ready + in-progress-mine, so this is a clean split.
  const availableTasks = regularTasks.filter(t => t.status === 'ready')      // unclaimed pool (ribbons)
  const yourTasks = regularTasks.filter(t => t.status === 'in_progress')     // claimed by me (cards)

  // Consolidated miller/siever runs, split by whether this worker has started them. Sorted by deadline.
  const runEntries = [
    ...groupByVariety(millTasks, runHorizon).map(run => ({ sort: run.soonestDeadline, run, role: 'miller' as const })),
    ...groupByVariety(sieveTasks, runHorizon).map(run => ({ sort: run.soonestDeadline, run, role: 'siever' as const })),
  ].sort((a, b) => a.sort - b.sort)
  const availableRuns = runEntries.filter(e => e.run.leadTask.status === 'ready')
  const yourRuns = runEntries.filter(e => e.run.leadTask.status === 'in_progress')

  // Completed section: one list newest-completion first — runs (timestamped by their latest task) and
  // individual cards together. Reopen is greyed when a later step already started (see canReopen).
  const taskTs = (t: Task) => (t.completedAt ? Date.parse(t.completedAt) : 0)
  const completedEntries = [
    ...groupByVariety(reopenable.filter(t => MILL_TYPES.has(t.taskType)), runHorizon).map(run => ({
      ts: Math.max(...run.tasks.map(taskTs)),
      node: <CompletedRunCard key={`mill-${run.variety}`} run={run} role="miller" canReopen={run.tasks.some(t => t.canReopen !== false)} onReopen={() => reopenMerged(run.leadTask._id)} />,
    })),
    ...groupByVariety(reopenable.filter(t => SIEVE_TYPES.has(t.taskType)), runHorizon).map(run => ({
      ts: Math.max(...run.tasks.map(taskTs)),
      node: <CompletedRunCard key={`sieve-${run.variety}`} run={run} role="siever" canReopen={run.tasks.some(t => t.canReopen !== false)} onReopen={() => reopenMerged(run.leadTask._id)} />,
    })),
    ...reopenable.filter(t => !MILL_TYPES.has(t.taskType) && !SIEVE_TYPES.has(t.taskType)).map(t => ({
      ts: taskTs(t),
      node: <TaskCard key={t._id} task={t} reopenable onReopen={() => reopen(t._id)} onComplete={fetchTasks} />,
    })),
  ].sort((a, b) => b.ts - a.ts)

  if (loading) return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <p className="text-gray-400">Loading tasks…</p>
    </div>
  )

  const firstName = user?.displayName?.trim().split(/\s+/)[0] || 'Your'
  const poss = firstName === 'Your' ? 'Your' : `${firstName}’s`

  const divider = (label: string, strong = false) => (
    <div className={`flex items-center gap-2 ${strong ? 'pt-4 pb-2' : 'pt-3 pb-1'}`} key={`divider-${label}`}>
      <span className={`text-[11px] font-bold uppercase tracking-wide ${strong ? 'text-blue-700 bg-blue-100 px-2 py-0.5 rounded-full' : 'text-gray-500'}`}>{label}</span>
      <div className={`flex-1 border-t ${strong ? 'border-solid border-blue-300' : 'border-dashed border-gray-300'}`} />
    </div>
  )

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

        {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>}
        {claimErr && <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{claimErr}</div>}

        {/* ── AVAILABLE ── the unclaimed pool. Tapping a ribbon claims it (→ Your Tasks). ── */}
        {divider('Available Tasks')}
        <div className="space-y-2 min-h-[2.5rem]">
          {availableRuns.map(e => (
            <RunRibbon key={`${e.role}-run-${e.run.leadTask._id}`} run={e.run} role={e.role}
              onClaim={() => claimRun(e.run.leadTask._id, e.run.nearJobIds)} />
          ))}
          {availableTasks.map(t => (
            <IncomingRibbon key={t._id} task={t} onOpen={() => claimTask(t)} onQuickDone={fetchTasks} />
          ))}
          {availableTasks.length === 0 && availableRuns.length === 0 && (
            <p className="text-[11px] text-gray-300 text-center py-2.5">No tasks available right now</p>
          )}
        </div>

        {/* ── YOUR TASKS ── claimed + in progress. Each can be released back to the pool. ── */}
        {divider(`${poss} Tasks`)}
        {yourRuns.map(e => (
          <VarietyRunCard key={`${e.role}-run-${e.run.leadTask._id}`} run={e.run} role={e.role}
            onComplete={fetchTasks} onRelease={() => releaseRun(e.run.leadTask._id)} />
        ))}
        {yourTasks.map((task, i) => {
          const showHeader = task.jobId && task.jobId._id !== yourTasks[i - 1]?.jobId?._id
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
              <TaskCard task={task} onComplete={fetchTasks} onCompletingChange={onCompletingChange}
                onRelease={() => releaseTask(task._id)} initialExpanded={expandId === task._id} avail={availability[task._id]} />
            </div>
          )
        })}
        {yourTasks.length === 0 && yourRuns.length === 0 && (
          <p className="text-[11px] text-gray-300 text-center py-2.5">Nothing in progress — tap a task above to start</p>
        )}

        {/* ── COMPLETED ── your finished trail, newest first. ── */}
        {!error && reopenable.length > 0 && (
          <div className="space-y-3">
            {divider(`${poss} Completed Tasks`, true)}
            {completedEntries.map(e => e.node)}
          </div>
        )}

        {!error && tasks.length === 0 && reopenable.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400">No tasks assigned</p>
            <p className="text-sm text-gray-300 mt-1">Check back soon</p>
          </div>
        )}
      </div>
    </div>
  )
}
