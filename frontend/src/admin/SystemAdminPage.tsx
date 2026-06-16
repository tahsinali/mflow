import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface Job { _id: string; product: string; holdReason?: string; qty?: number; unit?: string; clientName?: string; expiryDate?: string }

const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
const jobMetaLine = (j: Job) => [
  j.qty != null ? `${j.qty} ${j.unit ?? 'kg'}` : '',
  j.expiryDate ? `exp ${fmtDate(j.expiryDate)}` : '',
  j.clientName || '',
].filter(Boolean).join(' · ')

export default function SystemAdminPage() {
  const { user, logout } = useAuth()
  const [stats, setStats] = useState<{ jobs: number; tasks: number } | null>(null)
  const [held, setHeld] = useState<Job[]>([])
  const [confirm, setConfirm] = useState<'purge' | 'golive' | null>(null)
  const [closing, setClosing] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [interval, setIntervalMin] = useState<number | ''>('')
  const [savedInterval, setSavedInterval] = useState<number | null>(null)
  const [savingInterval, setSavingInterval] = useState(false)
  const [intervalError, setIntervalError] = useState<string | null>(null)

  const load = async () => {
    setStats(await apiGet('/admin/test-data-stats'))
    setHeld(await apiGet<Job[]>('/jobs?status=qc_hold'))
    const cfg = await apiGet<{ millCheckIntervalMinutes: number }>('/mill-runs/config')
    setSavedInterval(cfg.millCheckIntervalMinutes)
    setIntervalMin(cfg.millCheckIntervalMinutes)
  }
  useEffect(() => { load() }, [])

  const saveInterval = async () => {
    if (interval === '' || Number(interval) < 1) return
    setSavingInterval(true)
    try {
      await apiPatch('/mill-runs/config', { millCheckIntervalMinutes: Number(interval) })
      setSavedInterval(Number(interval))
      setIntervalError(null)
    } catch {
      setIntervalError("Couldn't save — check your permissions.")
    } finally { setSavingInterval(false) }
  }

  const purge = async () => { await apiPost('/admin/purge-test-data'); setConfirm(null); load() }
  const goLive = async () => { await apiPost('/admin/go-live'); setConfirm(null); alert('Now LIVE — new jobs are real data.') }
  const closeJob = async (id: string) => { await apiPost(`/jobs/${id}/close`, { reason }); setClosing(null); setReason(''); load() }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <div className="flex justify-between items-start">
        <h1 className="font-semibold text-gray-900">System Admin (Plant Manager)</h1>
        <button onClick={logout} className="text-sm text-gray-500">Sign out</button>
      </div>
      <p className="text-xs text-gray-400 -mt-2">{user?.email}</p>
      <a href="/config" className="text-sm text-blue-600">→ Product Config</a>

      <div className="bg-amber-50 border-l-4 border-l-amber-400 rounded-lg p-4">
        <p className="font-semibold text-amber-800">Mode: PILOT</p>
        <p className="text-xs text-gray-600">All new jobs are auto-marked as test data.</p>
        <button onClick={() => setConfirm('golive')} className="mt-2 w-full border border-amber-300 text-amber-800 rounded-lg py-2 text-sm font-medium">Go live (real data) →</button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Purge test data</p>
        <p className="text-xs text-gray-600 mt-1">Deletes only test jobs ({stats?.jobs ?? '…'} jobs · {stats?.tasks ?? '…'} tasks) and their timers. Real data is never touched.</p>
        <button onClick={() => setConfirm('purge')} className="mt-2 w-full bg-red-600 text-white rounded-lg py-2.5 text-sm font-medium">Purge test data</button>
      </div>

      {confirm && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm">
          <p className="text-red-700">{confirm === 'purge' ? `Delete ${stats?.jobs ?? 0} test jobs? Cannot be undone.` : 'Switch to LIVE? New jobs become real & protected. One-way.'}</p>
          <div className="grid grid-cols-2 gap-2 mt-2">
            <button onClick={confirm === 'purge' ? purge : goLive} className="bg-red-600 text-white rounded-lg py-2 text-sm">Yes, proceed</button>
            <button onClick={() => setConfirm(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold">Mill check interval</p>
        <p className="text-xs text-gray-600">How often the floor-wide mill check fires (minutes). One alert covers all running mills.</p>
        <div className="flex gap-2 items-center">
          <input type="number" min={1} max={480} value={interval}
            onChange={e => setIntervalMin(e.target.value === '' ? '' : Number(e.target.value))}
            className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <span className="text-sm text-gray-500">minutes</span>
          <button onClick={saveInterval}
            disabled={savingInterval || interval === '' || Number(interval) < 1 || Number(interval) === savedInterval}
            className="ml-auto bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
            {savingInterval ? 'Saving…' : 'Save'}</button>
        </div>
        {intervalError && <p className="text-xs text-red-600">{intervalError}</p>}
        {savedInterval !== null && <p className="text-xs text-gray-400">Currently every {savedInterval} min.</p>}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Held jobs ({held.length})</p>
        {held.map(j => (
          <div key={j._id} className="border-t pt-2 mt-2">
            <p className="text-sm">{j.product} — <span className="text-red-700">{j.holdReason}</span></p>
            {jobMetaLine(j) && <p className="text-[11px] text-gray-400">{jobMetaLine(j)}</p>}
            {closing === j._id ? (
              <div className="mt-1 space-y-1">
                <input value={reason} onChange={e => setReason(e.target.value)} placeholder="reason (required)" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={() => reason && closeJob(j._id)} className="bg-red-600 text-white rounded-lg py-2 text-sm">Confirm close</button>
                  <button onClick={() => setClosing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
                </div>
              </div>
            ) : (
              <button onClick={() => setClosing(j._id)} className="mt-1 text-xs text-red-600">Close held job</button>
            )}
          </div>
        ))}
        {held.length === 0 && <p className="text-sm text-gray-400">None.</p>}
      </div>
    </div>
  )
}
