import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface Job { _id: string; product: string; holdReason?: string; qty?: number; unit?: string; clientName?: string; expiryDate?: string }

const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
const jobMetaLine = (j: Job) => [
  j.qty != null ? `${j.qty} ${j.unit ?? 'kg'}` : '',
  j.expiryDate ? `exp ${fmtDate(j.expiryDate)}` : '',
  j.clientName || '',
].filter(Boolean).join(' · ')

// Jobs quarantined by a failed quality gate (status qc_hold). Viewable by managers;
// only the plant_manager can close (cancel) a held job (backend gate on /jobs/:id/close).
export default function HeldJobsPage() {
  const { user } = useAuth()
  const canClose = user?.roles.includes('plant_manager') ?? false
  const [held, setHeld] = useState<Job[]>([])
  const [loading, setLoading] = useState(true)
  const [closing, setClosing] = useState<string | null>(null)
  const [reason, setReason] = useState('')

  const load = async () => {
    setHeld(await apiGet<Job[]>('/jobs?status=qc_hold'))
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const closeJob = async (id: string) => { await apiPost(`/jobs/${id}/close`, { reason }); setClosing(null); setReason(''); load() }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Held Jobs ({held.length})</h1>
      <p className="text-xs text-gray-400 -mt-2">Jobs quarantined by a failed quality gate.</p>

      {loading && <p className="text-sm text-gray-400">Loading…</p>}

      {!loading && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          {held.map(j => (
            <div key={j._id} className="border-t first:border-t-0 pt-2 mt-2 first:pt-0 first:mt-0">
              <p className="text-sm">{j.product} — <span className="text-red-700">{j.holdReason}</span></p>
              {jobMetaLine(j) && <p className="text-[11px] text-gray-400">{jobMetaLine(j)}</p>}
              {canClose && (closing === j._id ? (
                <div className="mt-1 space-y-1">
                  <input value={reason} onChange={e => setReason(e.target.value)} placeholder="reason (required)" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={() => reason && closeJob(j._id)} className="bg-red-600 text-white rounded-lg py-2 text-sm">Confirm close</button>
                    <button onClick={() => setClosing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <button onClick={() => setClosing(j._id)} className="mt-1 text-xs text-red-600">Close held job</button>
              ))}
            </div>
          ))}
          {held.length === 0 && <p className="text-sm text-gray-400">None.</p>}
        </div>
      )}
    </div>
  )
}
