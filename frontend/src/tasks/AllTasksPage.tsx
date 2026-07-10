import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

interface TaskRow {
  _id: string; taskType: string; roleRequired: string; status: 'ready' | 'in_progress'
  assignedTo: string | null; assignedToName: string | null
  job: { shortId: string | null; product: string | null; grainVariety: string | null; deliveryDeadline: string | null } | null
}
interface Worker { uid: string; displayName: string; roles: string[] }
interface AllTasks { tasks: TaskRow[]; workers: Worker[] }

// Humanise a taskType: drop the role prefix, spaces, capitalise. e.g. qm_grain_inspection → Grain inspection.
const humanType = (t: string) => {
  const s = t.replace(/^(qm|miller|siever|packer|blender)_/, '').replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}
const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : ''

export default function AllTasksPage() {
  const [tasks, setTasks] = useState<TaskRow[]>([])
  const [workers, setWorkers] = useState<Worker[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = async () => {
    try { const r = await apiGet<AllTasks>('/tasks/all'); setTasks(r.tasks); setWorkers(r.workers); setErr(null) }
    catch { setErr("Couldn't load tasks — plant/operations managers only.") }
  }
  useEffect(() => { load() }, [])

  const assign = async (taskId: string, uid: string) => {
    if (!uid) return
    setBusy(taskId); setErr(null)
    try { await apiPost(`/tasks/${taskId}/assign`, { uid }); await load() }
    catch { setErr('Assign failed — the task may have just been claimed.'); await load() }
    finally { setBusy(null) }
  }
  const release = async (taskId: string) => {
    setBusy(taskId); setErr(null)
    try { await apiPost(`/tasks/${taskId}/force-release`, {}); await load() }
    catch { setErr('Release failed.'); await load() }
    finally { setBusy(null) }
  }

  // Group by task type.
  const groups = new Map<string, TaskRow[]>()
  for (const t of tasks) { const g = groups.get(t.taskType) ?? []; g.push(t); groups.set(t.taskType, g) }
  const groupKeys = [...groups.keys()].sort()

  // Combobox candidates: workers whose roles include the task's required role; fall back to all workers.
  const candidates = (roleRequired: string) => {
    const m = workers.filter(w => w.roles.includes(roleRequired))
    return m.length ? m : workers
  }

  if (err && tasks.length === 0) return <div className="p-4 text-sm text-red-600">{err}</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">All Tasks</h1>
        <a href="/admin" className="text-sm text-blue-600">← Admin</a>
      </div>
      <p className="text-xs text-gray-400">Every active task across the floor. Assign an available task to a worker, or release an in-progress one back to the pool.</p>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {groupKeys.length === 0 && !err && <p className="text-sm text-gray-400">No active tasks right now.</p>}

      {groupKeys.map(tt => {
        const rows = groups.get(tt)!
        return (
          <div key={tt} className="bg-white rounded-lg shadow-sm">
            <p className="text-xs font-bold text-gray-700 uppercase tracking-wide px-4 pt-3 pb-1">{humanType(tt)} ({rows.length})</p>
            <div className="divide-y divide-gray-100">
              {rows.map(t => (
                <div key={t._id} className="px-4 py-2 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-gray-800 truncate">
                      {t.job?.shortId && <span className="font-medium">{t.job.shortId}</span>}
                      {t.job?.shortId ? ' · ' : ''}<span className="capitalize">{t.job?.product ?? t.job?.grainVariety ?? '—'}</span>
                    </p>
                    <p className="text-[11px] text-gray-400 capitalize">{t.roleRequired.replace(/_/g, ' ')}{t.job?.deliveryDeadline ? ` · 🚚 ${fmtDate(t.job.deliveryDeadline)}` : ''}</p>
                  </div>
                  {t.status === 'in_progress' ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs bg-blue-100 text-blue-700 rounded-full px-2 py-0.5 max-w-[8rem] truncate">{t.assignedToName ?? 'assigned'}</span>
                      <button onClick={() => release(t._id)} disabled={busy === t._id} className="text-xs text-red-600 disabled:opacity-40">release</button>
                    </div>
                  ) : (
                    <select disabled={busy === t._id} value="" onChange={e => assign(t._id, e.target.value)}
                      className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white shrink-0 max-w-[9rem]">
                      <option value="">Assign…</option>
                      {candidates(t.roleRequired).map(w => <option key={w.uid} value={w.uid}>{w.displayName}</option>)}
                    </select>
                  )}
                </div>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}
