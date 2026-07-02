import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface JobSummary { jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }
interface ExpiredPo {
  _id: string; poNumber?: string; clientName?: string; poExpiryDate?: string; expiredAt?: string
  producedKg: number; strandedPackedUnits: number; jobs: JobSummary[]
}

const dateVal = (d?: string) => (d ? d.slice(0, 10) : '')
const todayStr = () => new Date().toISOString().slice(0, 10)

export default function ExpiredPosPage() {
  const nav = useNavigate()
  const { user } = useAuth()
  const canReopen = user?.roles.includes('plant_manager') || user?.roles.includes('ops_manager')
  const [items, setItems] = useState<ExpiredPo[]>([])
  const [reopening, setReopening] = useState<string | null>(null)
  const [newDate, setNewDate] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = async () => setItems(await apiGet<ExpiredPo[]>('/po/expired'))
  useEffect(() => { load() }, [])

  const reopen = async (id: string) => {
    const d = newDate[id]
    if (!d || d < todayStr()) { setErr('Pick a new expiry date today or later.'); return }
    setBusy(id); setErr(null)
    try { await apiPost(`/po/${id}/reopen`, { poExpiryDate: d }); setReopening(null); await load() }
    catch { setErr("Couldn't reopen — pick a future date and check the backend connection.") }
    finally { setBusy(null) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Expired Sales Orders</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {items.length === 0 && <p className="text-sm text-gray-400">No expired Sales Orders.</p>}
      {items.map(po => (
        <div key={po._id} className="bg-white rounded-lg p-3 shadow-sm border-l-4 border-l-red-400 space-y-1">
          <div className="flex justify-between items-baseline">
            <p className="font-medium text-gray-900 text-sm">{po.poNumber || '(no PO#)'}</p>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700">EXPIRED</span>
          </div>
          <p className="text-xs text-gray-400">{po.clientName} · expiry {dateVal(po.poExpiryDate)} · expired {dateVal(po.expiredAt)}</p>
          <p className="text-xs text-gray-600">Left behind: <b>{po.producedKg} kg</b> flour (now in pool) · <b>{po.strandedPackedUnits}</b> packed units</p>
          <ul className="text-[11px] text-gray-500">
            {po.jobs.map(j => (
              <li key={j.jobId}>{j.variety ?? '—'} · was {j.statusBeforeExpiry ?? 'n/a'} · {j.haltedTaskCount} tasks halted</li>
            ))}
          </ul>
          {canReopen && (reopening === po._id ? (
            <div className="flex items-center gap-2 pt-1">
              <input type="date" min={todayStr()} value={newDate[po._id] ?? ''}
                onChange={e => setNewDate(s => ({ ...s, [po._id]: e.target.value }))}
                className="border border-gray-200 rounded px-2 py-1 text-sm" />
              <button onClick={() => reopen(po._id)} disabled={busy === po._id}
                className="text-xs font-semibold text-white bg-green-600 rounded px-3 py-1 disabled:opacity-50">
                {busy === po._id ? 'Reopening…' : 'Confirm reopen'}</button>
              <button onClick={() => setReopening(null)} className="text-xs text-gray-500">Cancel</button>
            </div>
          ) : (
            <button onClick={() => setReopening(po._id)} className="text-xs text-blue-600 pt-1">Reopen with new expiry date</button>
          ))}
        </div>
      ))}
    </div>
  )
}
