import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { apiGet } from '../api/client'

interface UserRow { uid: string; displayName: string; roles: string[]; isActive: boolean }
interface WorkRow {
  taskId: string; jobId: string; taskType: string; taskLabel: string
  taskStatus: string; when: string | null; completedAt: string | null; durationMinutes: number | null
  jobShortId: string | null; product: string | null; grainVariety: string | null
  poNumbers: string[]; targetDispatch: string | null; producedLabel: string | null; producedQty: number | null; producedUnit: string | null
  goodsStatus: string; goodsDispatched: boolean
}

type Preset = 'today' | 'yesterday' | '7d' | 'range'

const IST = 5.5 * 3600 * 1000
const DAY = 24 * 3600 * 1000
// UTC instant of IST-midnight for the IST day containing `d`.
const istMidnight = (d: Date) => { const t = new Date(d.getTime() + IST); t.setUTCHours(0, 0, 0, 0); return new Date(t.getTime() - IST) }
// value for a native <input type=date> in IST (YYYY-MM-DD)
const istDateInput = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10)

// numerals-only Indian date + time (DD/MM/YYYY HH:mm), IST
const fmtDateTime = (iso: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}
// numerals-only Indian date (DD/MM/YYYY), IST, no time
const fmtDate = (iso: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' })
}

function rangeFor(preset: Preset, fromInput: string, toInput: string): { from?: string; to?: string } {
  const now = new Date()
  const mid = istMidnight(now)
  if (preset === 'today') return { from: mid.toISOString(), to: new Date(mid.getTime() + DAY).toISOString() }
  if (preset === 'yesterday') return { from: new Date(mid.getTime() - DAY).toISOString(), to: mid.toISOString() }
  if (preset === '7d') return { from: new Date(mid.getTime() - 6 * DAY).toISOString(), to: new Date(mid.getTime() + DAY).toISOString() }
  // custom range: inclusive of both endpoint days
  const from = fromInput ? istMidnight(new Date(fromInput + 'T00:00:00Z')) : undefined
  const to = toInput ? new Date(istMidnight(new Date(toInput + 'T00:00:00Z')).getTime() + DAY) : undefined
  return { from: from?.toISOString(), to: to?.toISOString() }
}

const STATUS_CHIP: Record<string, string> = {
  pending: 'bg-gray-100 text-gray-600', in_progress: 'bg-amber-100 text-amber-700',
  qc_hold: 'bg-red-100 text-red-700', completed: 'bg-blue-100 text-blue-700',
  dispatched: 'bg-green-100 text-green-700', cancelled: 'bg-gray-100 text-gray-400 line-through',
  expired: 'bg-gray-100 text-gray-400', held: 'bg-red-100 text-red-700',
  superseded: 'bg-indigo-50 text-indigo-600',
}
// task status → chip + label (done reads as "Completed")
const TASK_STATUS_CHIP: Record<string, string> = {
  in_progress: 'bg-amber-100 text-amber-700', done: 'bg-green-100 text-green-700',
  expired: 'bg-gray-100 text-gray-400', cancelled: 'bg-gray-100 text-gray-400 line-through',
  held: 'bg-red-100 text-red-700',
}
const taskStatusLabel = (s: string) => (s === 'done' ? 'Completed' : s.replace(/_/g, ' '))

export default function WorkHistoryPage() {
  const [users, setUsers] = useState<UserRow[]>([])
  const [userId, setUserId] = useState('')
  const [userQuery, setUserQuery] = useState('')
  const [userOpen, setUserOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  const [preset, setPreset] = useState<Preset>('today')
  const [fromInput, setFromInput] = useState('')
  const [toInput, setToInput] = useState('')
  const [po, setPo] = useState('')
  const [shortId, setShortId] = useState('')
  const [product, setProduct] = useState('')

  const [rows, setRows] = useState<WorkRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { apiGet<{ users: UserRow[] }>('/work-history/users').then(r => setUsers(r.users)).catch(e => setError(String(e))) }, [])

  // close combobox on outside click
  useEffect(() => {
    const h = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setUserOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])

  const selectedUser = users.find(u => u.uid === userId)
  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase()
    return (q ? users.filter(u => u.displayName.toLowerCase().includes(q) || u.roles.some(r => r.includes(q))) : users).slice(0, 40)
  }, [users, userQuery])

  // fetch rows whenever a user is chosen or any filter changes
  useEffect(() => {
    if (!userId) { setRows([]); return }
    const { from, to } = rangeFor(preset, fromInput, toInput)
    if (preset === 'range' && (!from || !to)) return // wait for both dates
    const params = new URLSearchParams({ userId })
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    if (po.trim()) params.set('po', po.trim())
    if (shortId.trim()) params.set('shortId', shortId.trim())
    if (product.trim()) params.set('product', product.trim())
    setLoading(true); setError(null)
    apiGet<{ rows: WorkRow[] }>(`/work-history?${params.toString()}`)
      .then(r => setRows(r.rows))
      .catch(e => setError(String(e)))
      .finally(() => setLoading(false))
  }, [userId, preset, fromInput, toInput, po, shortId, product])

  const producedTotal = useMemo(() => {
    const kg = rows.filter(r => r.producedUnit === 'kg').reduce((s, r) => s + (r.producedQty ?? 0), 0)
    const units = rows.filter(r => r.producedUnit === 'units').reduce((s, r) => s + (r.producedQty ?? 0), 0)
    return { kg: Math.round(kg), units }
  }, [rows])

  const inp = 'border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-5xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-gray-900">Work History</h1>
        <a href="/tasks" className="text-sm text-blue-600">← Back</a>
      </div>
      <p className="text-xs text-gray-500 -mt-2">Tasks by worker — what they made, when, the task's status, and where the goods ended up.</p>

      {/* User combobox */}
      <div ref={boxRef} className="relative max-w-sm">
        <label className="text-xs font-medium text-gray-500 mb-1 block">Worker</label>
        <div className="flex items-center gap-1 border border-gray-200 rounded-lg px-2 py-1.5 bg-white">
          <Search size={14} className="text-gray-400 shrink-0" />
          <input
            className="text-sm outline-none flex-1 min-w-0 bg-transparent"
            placeholder="Search a worker…"
            value={selectedUser && !userOpen ? selectedUser.displayName : userQuery}
            onChange={e => { setUserQuery(e.target.value); setUserOpen(true) }}
            onFocus={() => { setUserOpen(true); setUserQuery('') }}
          />
          {selectedUser && (
            <button onClick={() => { setUserId(''); setUserQuery(''); setRows([]) }} aria-label="Clear worker" className="text-gray-400 hover:text-gray-600">
              <X size={14} />
            </button>
          )}
        </div>
        {userOpen && filteredUsers.length > 0 && (
          <div className="absolute z-10 mt-1 w-full max-h-64 overflow-y-auto bg-white border border-gray-200 rounded-lg shadow-lg">
            {filteredUsers.map(u => (
              <button
                key={u.uid}
                onClick={() => { setUserId(u.uid); setUserOpen(false); setUserQuery('') }}
                className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 flex items-center justify-between gap-2"
              >
                <span className={u.isActive ? '' : 'text-gray-400'}>{u.displayName}{!u.isActive && ' (inactive)'}</span>
                <span className="text-[10px] text-gray-400 truncate">{u.roles.join(', ')}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium text-gray-500">Range
          <select className={`${inp} block mt-0.5`} value={preset} onChange={e => setPreset(e.target.value as Preset)}>
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="7d">Last 7 days</option>
            <option value="range">Custom range…</option>
          </select>
        </label>
        {preset === 'range' && (
          <>
            <label className="text-xs font-medium text-gray-500">From
              <input type="date" className={`${inp} block mt-0.5`} value={fromInput} max={toInput || istDateInput(new Date())} onChange={e => setFromInput(e.target.value)} />
            </label>
            <label className="text-xs font-medium text-gray-500">To
              <input type="date" className={`${inp} block mt-0.5`} value={toInput} min={fromInput} max={istDateInput(new Date())} onChange={e => setToInput(e.target.value)} />
            </label>
          </>
        )}
        <label className="text-xs font-medium text-gray-500">PO
          <input className={`${inp} block mt-0.5 w-28`} placeholder="PO no." value={po} onChange={e => setPo(e.target.value)} />
        </label>
        <label className="text-xs font-medium text-gray-500">Job code
          <input className={`${inp} block mt-0.5 w-24`} placeholder="SH-…" value={shortId} onChange={e => setShortId(e.target.value)} />
        </label>
        <label className="text-xs font-medium text-gray-500">Product
          <input className={`${inp} block mt-0.5 w-36`} placeholder="Product name" value={product} onChange={e => setProduct(e.target.value)} />
        </label>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {/* Results */}
      {!userId ? (
        <p className="text-sm text-gray-400 py-8 text-center">Pick a worker to see their history.</p>
      ) : loading ? (
        <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-8 text-center">No work for this worker in the selected range/filters.</p>
      ) : (
        <>
          <div className="text-xs text-gray-500">
            {rows.length} task{rows.length !== 1 ? 's' : ''}
            {(producedTotal.kg > 0 || producedTotal.units > 0) && (
              <> · produced {producedTotal.kg > 0 && <b>{producedTotal.kg.toLocaleString('en-IN')} kg</b>}
                {producedTotal.kg > 0 && producedTotal.units > 0 && ' · '}
                {producedTotal.units > 0 && <b>{producedTotal.units.toLocaleString('en-IN')} units</b>}</>
            )}
          </div>
          <div className="overflow-x-auto bg-white rounded-lg border border-gray-200">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-100">
                  <th className="px-3 py-2 font-medium">Date / Time</th>
                  <th className="px-3 py-2 font-medium">PO</th>
                  <th className="px-3 py-2 font-medium">Job</th>
                  <th className="px-3 py-2 font-medium">Target dispatch</th>
                  <th className="px-3 py-2 font-medium">Task</th>
                  <th className="px-3 py-2 font-medium">Task status</th>
                  <th className="px-3 py-2 font-medium">Produced</th>
                  <th className="px-3 py-2 font-medium">Goods status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.taskId} className="border-b border-gray-50 last:border-0">
                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{fmtDateTime(r.when)}</td>
                    <td className="px-3 py-2 text-gray-700">{r.poNumbers.length ? r.poNumbers.join(', ') : '—'}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className="font-mono text-gray-800">{r.jobShortId ?? '—'}</span>
                      {r.product && <span className="text-gray-400 block text-[11px]">{r.product}</span>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{fmtDate(r.targetDispatch)}</td>
                    <td className="px-3 py-2 text-gray-700">{r.taskLabel}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full capitalize ${TASK_STATUS_CHIP[r.taskStatus] ?? 'bg-gray-100 text-gray-500'}`}>
                        {taskStatusLabel(r.taskStatus)}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-gray-800">{r.producedLabel ?? '—'}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_CHIP[r.goodsStatus] ?? 'bg-gray-100 text-gray-500'}`}>
                        {r.goodsDispatched ? 'Dispatched' : r.goodsStatus.replace(/_/g, ' ')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
