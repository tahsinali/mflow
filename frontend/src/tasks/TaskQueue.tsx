import { useEffect, useRef, useState } from 'react'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import VarietyRunCard from './VarietyRunCard'
import RunRibbon from './RunRibbon'
import CompletedRunCard from './CompletedRunCard'
import IncomingRibbon from './IncomingRibbon'
import { groupByVariety, groupCompletedRuns } from './consolidation'
import MillStatusBar from '../miller/MillStatusBar'
import MillCheckWatcher from '../miller/MillCheckWatcher'
import TodoRegions from '../todos/TodoRegions'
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
// Only the two real steps of a sieve run consolidate into the run card: Setup then Run. The post-run
// clean and log-choker are folded into the Sieve Run form (#1), so they're no longer run steps — any
// legacy standalone task of those types renders as its own card instead of hijacking the run's lead.
const SIEVE_TYPES = new Set([
  'siever_sieve_setup',
  'siever_sieve_run',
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
  // Optional client focus (by GSTIN, the client key). Only surfaces when the queue spans ≥2 clients.
  // All three filters persist across a refresh (sessionStorage) — losing them on every reload was
  // needless re-work — and are pruned below if the value vanishes from the queue.
  const [clientFilter, setClientFilter] = useStickyState('mytasks.client')
  // Optional product focus (by base product name, NOT SKU). Only surfaces when the queue spans ≥2
  // products. Stacks with the client filter so Client + Product narrows a big queue quickly.
  const [productFilter, setProductFilter] = useStickyState('mytasks.product')
  // Optional dispatch-date focus (by the job's dispatch date / deliveryDeadline, bucketed to the IST
  // day). Only surfaces when the queue spans ≥2 dispatch days. Stacks with client + product.
  const [dispatchFilter, setDispatchFilter] = useStickyState('mytasks.dispatch')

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

  // ---- client focus ----
  // Distinct clients across the whole queue (active + completed) for the dropdown; keyed by GSTIN.
  const clientMap = new Map<string, string>()
  for (const t of [...tasks, ...reopenable]) {
    const g = t.jobId?.clientGstin
    if (g && !clientMap.has(g)) clientMap.set(g, t.jobId?.clientName ?? g)
  }
  const clients = [...clientMap.entries()].map(([clientGstin, clientName]) => ({ clientGstin, clientName }))
    .sort((a, b) => a.clientName.localeCompare(b.clientName))
  const matchesClient = (t: Task) => !clientFilter || t.jobId?.clientGstin === clientFilter

  // ---- product focus ----
  // Distinct BASE products (job.product, not the SKU/pack-size label) across the whole queue.
  const productSet = new Set<string>()
  for (const t of [...tasks, ...reopenable]) { const p = t.jobId?.product; if (p) productSet.add(p) }
  const products = [...productSet].sort((a, b) => a.localeCompare(b))
  const matchesProduct = (t: Task) => !productFilter || t.jobId?.product === productFilter

  // ---- dispatch-date focus ----
  // A native calendar picker (not a dropdown of every date — that grows unbounded over time). We
  // bucket each task by its dispatch date (deliveryDeadline) to the IST calendar day; the picker's
  // value is a YYYY-MM-DD day key, and we clamp its min/max to the range actually present in the
  // queue so it can't roam into empty months.
  const istDayKey = (iso?: string) => {
    if (!iso) return ''
    const d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
  }
  const dispatchDaySet = new Set<string>()
  for (const t of [...tasks, ...reopenable]) { const k = istDayKey(t.jobId?.deliveryDeadline); if (k) dispatchDaySet.add(k) }
  const dispatchDays = [...dispatchDaySet].sort()  // chronological, for the ≥2 gate + min/max clamp
  const matchesDispatch = (t: Task) => !dispatchFilter || istDayKey(t.jobId?.deliveryDeadline) === dispatchFilter

  // A restored filter whose value has left the queue (its jobs shipped) would hide its own control —
  // each renders only at ≥2 options — leaving an unexplained empty board. Prune once loaded.
  const loaded = !loading
  usePruneStaleFilter(clientFilter, setClientFilter, clients.map(c => c.clientGstin), loaded)
  usePruneStaleFilter(productFilter, setProductFilter, products, loaded)
  usePruneStaleFilter(dispatchFilter, setDispatchFilter, dispatchDays, loaded)

  const matches = (t: Task) => matchesClient(t) && matchesProduct(t) && matchesDispatch(t)
  const filtered = clientFilter || productFilter || dispatchFilter
  const filteredTasks = tasks.filter(matches)
  const filteredReopenable = reopenable.filter(matches)

  // ---- categorize ----
  const isMiller = !!user?.roles.includes('miller')
  const isSiever = !!user?.roles.includes('siever')
  const millTasks = isMiller ? filteredTasks.filter(t => MILL_TYPES.has(t.taskType)) : []
  const sieveTasks = isSiever ? filteredTasks.filter(t => SIEVE_TYPES.has(t.taskType)) : []
  const consolidatedIds = new Set([...millTasks, ...sieveTasks].map(t => t._id))
  const regularTasks = filteredTasks.filter(t => !consolidatedIds.has(t._id))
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

  // Runs stack the SAME way as individual cards — no longer pinned above them. Available: newest-ready
  // first; Your Tasks: most-recently-claimed (startedAt) first, so the card you just opened is on top.
  const ms = (s?: string) => (s ? Date.parse(s) : 0)
  // Available ribbons are grouped by task TYPE (all Release Batch Code together, all Apply Labels
  // together, …) so a long unclaimed pool stays scannable instead of a readyAt-jumbled list. Type
  // groups are ordered by their soonest target date, and within a group ribbons show earliest target
  // first. Target = the job's dispatch date (deliveryDeadline), the same date every role now sees.
  const targetMs = (t: Task) => {
    const d = t.jobId?.deliveryDeadline ?? t.dueDate ?? t.jobId?.expiryDate
    const p = d ? Date.parse(d) : NaN
    return Number.isNaN(p) ? Infinity : p
  }
  const availableEntries = [
    ...availableRuns.map(e => ({ type: `${e.role}_run`, target: e.run.soonestDeadline,
      node: <RunRibbon key={`${e.role}-run-${e.run.leadTask._id}`} run={e.run} role={e.role} onClaim={() => claimRun(e.run.leadTask._id, e.run.nearJobIds)} /> })),
    ...availableTasks.map(t => ({ type: t.taskType, target: targetMs(t),
      node: <IncomingRibbon key={t._id} task={t} onOpen={() => claimTask(t)} onQuickDone={fetchTasks} /> })),
  ]
  const groupMinTarget = new Map<string, number>()
  for (const e of availableEntries) groupMinTarget.set(e.type, Math.min(groupMinTarget.get(e.type) ?? Infinity, e.target))
  availableEntries.sort((a, b) =>
    (groupMinTarget.get(a.type)! - groupMinTarget.get(b.type)!) ||  // soonest-due type group first
    a.type.localeCompare(b.type) ||                                 // stable tie → same types stay clustered
    (a.target - b.target))                                          // within a type: earliest target first
  const yourEntries = [
    ...yourRuns.map(e => ({ ts: ms((e.run.leadTask as Task).startedAt),
      node: <VarietyRunCard key={`${e.role}-run-${e.run.leadTask._id}`} run={e.run} role={e.role} onComplete={fetchTasks} onRelease={() => releaseRun(e.run.leadTask._id)} /> })),
    ...yourTasks.map(t => ({ ts: ms(t.startedAt),
      node: <TaskCard key={t._id} task={t} onComplete={fetchTasks} onCompletingChange={onCompletingChange} onRelease={() => releaseTask(t._id)} initialExpanded={expandId === t._id} avail={availability[t._id]} /> })),
  ].sort((a, b) => b.ts - a.ts)

  // Completed section: one list newest-completion first — runs (timestamped by their latest task) and
  // individual cards together. Reopen is greyed when a later step already started (see canReopen).
  const taskTs = (t: Task) => (t.completedAt ? Date.parse(t.completedAt) : 0)
  const completedEntries = [
    // Group by the actual completed RUN (not variety) so each finished mill/sieve run is its own card
    // and Reopen targets that run's lead — see groupCompletedRuns. Key on the lead task id (unique per
    // run) so two runs of the same variety don't collide.
    ...groupCompletedRuns(filteredReopenable.filter(t => MILL_TYPES.has(t.taskType)), runHorizon).map(run => ({
      ts: Math.max(...run.tasks.map(taskTs)),
      node: <CompletedRunCard key={`mill-${run.leadTask._id}`} run={run} role="miller" canReopen={run.tasks.some(t => t.canReopen !== false)} onReopen={() => reopenMerged(run.leadTask._id)} />,
    })),
    ...groupCompletedRuns(filteredReopenable.filter(t => SIEVE_TYPES.has(t.taskType)), runHorizon).map(run => ({
      ts: Math.max(...run.tasks.map(taskTs)),
      node: <CompletedRunCard key={`sieve-${run.leadTask._id}`} run={run} role="siever" canReopen={run.tasks.some(t => t.canReopen !== false)} onReopen={() => reopenMerged(run.leadTask._id)} />,
    })),
    ...filteredReopenable.filter(t => !MILL_TYPES.has(t.taskType) && !SIEVE_TYPES.has(t.taskType)).map(t => ({
      ts: taskTs(t),
      node: <TaskCard key={t._id} task={t} reopenable onReopen={() => reopen(t._id)} onComplete={fetchTasks} />,
    })),
  ].sort((a, b) => b.ts - a.ts).slice(0, 20)  // cap the completed section at the 20 most-recent cards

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

  return (
    <div>
      <div className="p-4 pb-0">
        <TodoRegions />
      </div>
      <MillStatusBar />
      <MillCheckWatcher />

      <div className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h2 className="text-sm font-medium text-gray-500 uppercase tracking-wide">
            My Tasks ({filteredTasks.length}{filtered ? ` of ${tasks.length}` : ''})
          </h2>
          <div className="flex items-center gap-2">
            {clients.length >= 2 && (
              <select value={clientFilter} onChange={e => setClientFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All clients</option>
                {clients.map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.clientName}</option>)}
              </select>
            )}
            {products.length >= 2 && (
              <select value={productFilter} onChange={e => setProductFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All products</option>
                {products.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
            {dispatchDays.length >= 2 && (
              <label className="flex items-center gap-1 text-xs text-gray-500">
                <span className="hidden sm:inline">Dispatch</span>
                <input
                  type="date"
                  value={dispatchFilter}
                  min={dispatchDays[0]}
                  max={dispatchDays[dispatchDays.length - 1]}
                  onChange={e => setDispatchFilter(e.target.value)}
                  aria-label="Filter by dispatch date"
                  className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white text-gray-700"
                />
                {dispatchFilter && (
                  <button onClick={() => setDispatchFilter('')} aria-label="Clear dispatch date"
                    className="text-gray-400 hover:text-gray-600 px-1 leading-none">✕</button>
                )}
              </label>
            )}
          </div>
        </div>

        {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>}
        {claimErr && <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{claimErr}</div>}

        {/* ── AVAILABLE ── the unclaimed pool. Runs and individual ribbons stack together, newest-ready
            on top. Tapping a ribbon claims it (→ Your Tasks). ── */}
        {divider('Available Tasks')}
        <div className="space-y-2 min-h-[2.5rem]">
          {availableEntries.map(e => e.node)}
          {availableEntries.length === 0 && (
            <p className="text-[11px] text-gray-300 text-center py-2.5">No tasks available right now</p>
          )}
        </div>

        {/* ── YOUR TASKS ── claimed + in progress, most-recently-opened on top (runs stack the same as
            cards). Each can be released back to the pool. ── */}
        {divider(`${poss} Tasks`)}
        {yourEntries.map(e => e.node)}
        {yourEntries.length === 0 && (
          <p className="text-[11px] text-gray-300 text-center py-2.5">Nothing in progress — tap a task above to start</p>
        )}

        {/* ── COMPLETED ── your finished trail, newest first. ── */}
        {!error && completedEntries.length > 0 && (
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
