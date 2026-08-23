import { useEffect, useState } from 'react'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { apiGet, apiPost } from '../api/client'
import { TASK_DISPLAY } from './TaskCard'

interface TaskRow {
  _id: string; taskType: string; roleRequired: string; status: 'ready' | 'in_progress'
  assignedTo: string | null; assignedToName: string | null
  eligibleUids: string[]
  job: {
    shortId: string | null; product: string | null; grainVariety: string | null
    skuLabel: string | null; clientName: string | null; clientGstin: string | null
    deliveryDeadline: string | null
  } | null
}
interface Worker { uid: string; displayName: string; roles: string[] }
interface Client { clientGstin: string; clientName: string; clientShortName: string | null }
interface AllTasks { tasks: TaskRow[]; workers: Worker[]; clients: Client[] }

// Mill/sieve tasks consolidate into per-variety RUNS — assign/release act on the whole run.
const RUN_TYPES = new Set(['miller_milling', 'siever_sieve_setup', 'siever_sieve_run'])

// Humanise a taskType: drop the role prefix, spaces, capitalise. e.g. qm_grain_inspection → Grain inspection.
const humanType = (t: string) => {
  if (TASK_DISPLAY[t]) return TASK_DISPLAY[t]
  const s = t.replace(/^(qm|miller|siever|packer|blender)_/, '').replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}
const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }) : ''
// Dispatch date bucketed to the IST calendar day (YYYY-MM-DD) — same basis as My Tasks' picker.
const istDayKey = (iso?: string | null) => {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
}

export default function AllTasksPage() {
  const [tasks, setTasks] = useState<TaskRow[]>([])
  const [workers, setWorkers] = useState<Worker[]>([])
  const [clients, setClients] = useState<Client[]>([])
  const [clientFilter, setClientFilter] = useStickyState('alltasks.client')
  // Optional product focus (base product name, not SKU) and dispatch-date focus — mirror My Tasks.
  // Each surfaces only when the board spans ≥2 of that value; all three filters stack, and all three
  // survive a refresh (sessionStorage), pruned below if the value leaves the board.
  const [productFilter, setProductFilter] = useStickyState('alltasks.product')
  const [dispatchFilter, setDispatchFilter] = useStickyState('alltasks.dispatch')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  const load = async () => {
    try { const r = await apiGet<AllTasks>('/tasks/all'); setTasks(r.tasks); setWorkers(r.workers); setClients(r.clients ?? []); setErr(null) }
    catch { setErr("Couldn't load tasks — plant/operations managers only.") }
    finally { setLoaded(true) }
  }
  useEffect(() => { load() }, [])

  const act = async (id: string, path: string, body: object) => {
    setBusy(id); setErr(null)
    try { await apiPost(`/tasks/${id}/${path}`, body) }
    catch { setErr('Action failed — the task may have just changed. Refreshing…') }
    finally { await load(); setBusy(null) }
  }
  const assign = (id: string, uid: string) => uid && act(id, 'assign', { uid })
  const release = (id: string) => act(id, 'force-release', {})
  const assignRun = (leadId: string, uid: string) => uid && act(leadId, 'assign-run', { uid })
  const releaseRun = (leadId: string) => act(leadId, 'force-release-run', {})

  // Distinct base products + dispatch days across the whole board (for the ≥2 gates + date clamp).
  const productSet = new Set<string>()
  for (const t of tasks) { const p = t.job?.product; if (p) productSet.add(p) }
  const products = [...productSet].sort((a, b) => a.localeCompare(b))
  const dispatchDaySet = new Set<string>()
  for (const t of tasks) { const k = istDayKey(t.job?.deliveryDeadline); if (k) dispatchDaySet.add(k) }
  const dispatchDays = [...dispatchDaySet].sort()

  // A restored filter whose value has left the board would hide its own control (the ≥2 gates below)
  // and leave an unexplained empty board. Prune once the fetch has settled.
  usePruneStaleFilter(clientFilter, setClientFilter, clients.map(c => c.clientGstin), loaded)
  usePruneStaleFilter(productFilter, setProductFilter, products, loaded)
  usePruneStaleFilter(dispatchFilter, setDispatchFilter, dispatchDays, loaded)

  // Group by task type (after client + product + dispatch-date filters; all three stack).
  const visible = tasks.filter(t =>
    (!clientFilter || t.job?.clientGstin === clientFilter) &&
    (!productFilter || t.job?.product === productFilter) &&
    (!dispatchFilter || istDayKey(t.job?.deliveryDeadline) === dispatchFilter),
  )
  const groups = new Map<string, TaskRow[]>()
  for (const t of visible) { const g = groups.get(t.taskType) ?? []; g.push(t); groups.set(t.taskType, g) }
  const groupKeys = [...groups.keys()].sort()

  const byVariety = (rows: TaskRow[]) => {
    const m = new Map<string, TaskRow[]>()
    for (const t of rows) { const v = t.job?.grainVariety ?? '—'; const g = m.get(v) ?? []; g.push(t); m.set(v, g) }
    return [...m.entries()]
  }
  // Eligible workers for a task = exactly those the backend flagged (role + skill). No fallback to all.
  const workersFor = (uids: string[]) => workers.filter(w => uids.includes(w.uid))
  const AssignSelect = ({ id, eligible, onPick }: { id: string; eligible: Worker[]; onPick: (id: string, uid: string) => void }) => (
    <select disabled={busy === id || eligible.length === 0} value="" onChange={e => onPick(id, e.target.value)}
      className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white shrink-0 max-w-[9rem] disabled:opacity-50">
      <option value="">{eligible.length ? 'Assign…' : 'No eligible worker'}</option>
      {eligible.map(w => <option key={w.uid} value={w.uid}>{w.displayName}</option>)}
    </select>
  )
  const AssignedPill = ({ name, onRelease, id, label }: { name: string | null; onRelease: () => void; id: string; label: string }) => (
    <div className="flex items-center gap-2 shrink-0">
      <span className="text-xs bg-blue-100 text-blue-700 rounded-full px-2 py-0.5 max-w-[8rem] truncate">{name ?? 'assigned'}</span>
      <button onClick={onRelease} disabled={busy === id} className="text-xs text-red-600 disabled:opacity-40">{label}</button>
    </div>
  )

  if (err && tasks.length === 0) return <div className="p-4 text-sm text-red-600">{err}</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">All Tasks</h1>
        <a href="/admin" className="text-sm text-blue-600">← Admin</a>
      </div>
      <p className="text-xs text-gray-400">Every active task across the floor. Assign an available task to a worker, or release an in-progress one. Mill &amp; sieve tasks are grouped into runs — assign/release act on the whole run.</p>
      {(clients.length > 0 || products.length >= 2 || dispatchDays.length >= 2) && (
        <div className="flex items-center gap-2 flex-wrap">
          {clients.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Client
              <select value={clientFilter} onChange={e => setClientFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All clients</option>
                {clients.map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.clientShortName ?? c.clientName}</option>)}
              </select>
            </label>
          )}
          {products.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Product
              <select value={productFilter} onChange={e => setProductFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All products</option>
                {products.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </label>
          )}
          {dispatchDays.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Dispatch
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
      )}
      {err && <p className="text-xs text-red-600">{err}</p>}
      {groupKeys.length === 0 && !err && <p className="text-sm text-gray-400">No active tasks right now.</p>}

      {groupKeys.map(tt => {
        const rows = groups.get(tt)!
        return (
          <div key={tt} className="bg-white rounded-lg shadow-sm">
            <p className="text-xs font-bold text-gray-700 uppercase tracking-wide px-4 pt-3 pb-1">{humanType(tt)} ({rows.length})</p>
            <div className="divide-y divide-gray-100">
              {RUN_TYPES.has(tt)
                ? byVariety(rows).map(([variety, runRows]) => {
                    const inProg = runRows.find(t => t.status === 'in_progress')
                    const lead = runRows.find(t => t.status === 'ready')
                    const role = runRows[0].roleRequired
                    return (
                      <div key={variety} className="px-4 py-2 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm text-gray-800 truncate"><span className="capitalize font-medium">{variety}</span> · run of {runRows.length}</p>
                          <p className="text-[11px] text-gray-400 capitalize">{role.replace(/_/g, ' ')} run</p>
                        </div>
                        {inProg
                          ? <AssignedPill id={inProg._id} name={inProg.assignedToName} label="release run" onRelease={() => releaseRun(inProg._id)} />
                          : lead
                            ? <AssignSelect id={lead._id} eligible={workersFor(lead.eligibleUids)} onPick={assignRun} />
                            : null}
                      </div>
                    )
                  })
                : rows.map(t => (
                    <div key={t._id} className="px-4 py-2 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm text-gray-800 truncate">
                          {t.job?.shortId && <span className="font-medium">{t.job.shortId}</span>}
                          {t.job?.shortId ? ' · ' : ''}<span className="capitalize">{t.job?.skuLabel ?? t.job?.product ?? t.job?.grainVariety ?? '—'}</span>
                        </p>
                        <p className="text-[11px] text-gray-400 capitalize">{t.roleRequired.replace(/_/g, ' ')}{t.job?.deliveryDeadline ? ` · 🚚 ${fmtDate(t.job.deliveryDeadline)}` : ''}</p>
                      </div>
                      {t.status === 'in_progress'
                        ? <AssignedPill id={t._id} name={t.assignedToName} label="release" onRelease={() => release(t._id)} />
                        : <AssignSelect id={t._id} eligible={workersFor(t.eligibleUids)} onPick={assign} />}
                    </div>
                  ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}
