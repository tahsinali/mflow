import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface Job { _id: string; product: string; holdReason?: string; qty?: number; unit?: string; clientName?: string; expiryDate?: string }
type Sched = { leadTimeOffsetDays: { milling: number; sieving: number; packing: number; dispatch: number; inbound: number }; weeklyOffDays: number[]; holidays: string[] }

const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
const jobMetaLine = (j: Job) => [
  j.qty != null ? `${j.qty} ${j.unit ?? 'kg'}` : '',
  j.expiryDate ? `exp ${fmtDate(j.expiryDate)}` : '',
  j.clientName || '',
].filter(Boolean).join(' · ')

export default function SystemAdminPage() {
  const { user, logout } = useAuth()
  type TestDataCounts = {
    jobs: number; tasks: number; subLots: number; packTallies: number; millRuns: number
    materials: number; boms: number; ledgers: number; vendors: number
    stockAdjustments: number; flags: number
  }
  const [stats, setStats] = useState<TestDataCounts | null>(null)
  const [held, setHeld] = useState<Job[]>([])
  const [confirm, setConfirm] = useState<'purge' | 'golive' | null>(null)
  const [closing, setClosing] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [interval, setIntervalMin] = useState<number | ''>('')
  const [savedInterval, setSavedInterval] = useState<number | null>(null)
  const [savingInterval, setSavingInterval] = useState(false)
  const [intervalError, setIntervalError] = useState<string | null>(null)
  const [sched, setSched] = useState<Sched | null>(null)
  const [newHol, setNewHol] = useState('')

  const load = async () => {
    setStats(await apiGet('/admin/test-data-stats'))
    setHeld(await apiGet<Job[]>('/jobs?status=qc_hold'))
    const cfg = await apiGet<{ millCheckIntervalMinutes: number }>('/mill-runs/config')
    setSavedInterval(cfg.millCheckIntervalMinutes)
    setIntervalMin(cfg.millCheckIntervalMinutes)
    setSched(await apiGet<Sched>('/admin/scheduling-config'))
  }
  useEffect(() => { load() }, [])

  const saveSched = async () => {
    if (!sched) return
    await apiPatch('/admin/scheduling-config', sched)
    await load()
    alert('Scheduling settings saved.')
  }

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
      <a href="/po" className="text-sm text-blue-600">📄 Ingest PO</a>
      <a href="/jobs/new" className="text-sm text-blue-600 ml-3">+ Create Job</a>
      <a href="/config" className="text-sm text-blue-600 ml-3">→ Product Config</a>
      <a href="/stock" className="text-sm text-blue-600 ml-3">→ Stock</a>
      <a href="/sku-catalog" className="text-sm text-blue-600 ml-3">→ SKU Catalog</a>
      <a href="/po/expired" className="text-sm text-blue-600 ml-3">→ Expired POs</a>
      <a href="/po/monitor" className="text-sm text-blue-600 ml-3">→ PO Monitor</a>
      <a href="/materials" className="text-sm text-blue-600 ml-3">→ Packing Materials</a>
      <a href="/materials/config" className="text-sm text-blue-600 ml-3">→ Material Config</a>
      <a href="/materials/po" className="text-sm text-blue-600 ml-3">→ Material POs</a>
      <a href="/company" className="text-sm text-blue-600 ml-3">→ Company Profile</a>
        <a href="/admin/users" className="text-sm text-blue-600 ml-3">→ Users &amp; Roles</a>

      <div className="bg-amber-50 border-l-4 border-l-amber-400 rounded-lg p-4">
        <p className="font-semibold text-amber-800">Mode: PILOT</p>
        <p className="text-xs text-gray-600">All new jobs are auto-marked as test data.</p>
        <button onClick={() => setConfirm('golive')} className="mt-2 w-full border border-amber-300 text-amber-800 rounded-lg py-2 text-sm font-medium">Go live (real data) →</button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Purge test data</p>
        <p className="text-xs text-gray-600 mt-1">
          Deletes all test data ({stats?.jobs ?? '…'} jobs · {stats?.tasks ?? '…'} tasks · {stats?.subLots ?? '…'} sub-lots · {stats?.packTallies ?? '…'} tallies · {stats?.millRuns ?? '…'} mill runs · {stats?.materials ?? '…'} materials · {stats?.boms ?? '…'} BOMs · {stats?.ledgers ?? '…'} ledger · {stats?.vendors ?? '…'} vendors · {stats?.stockAdjustments ?? '…'} stock adj · {stats?.flags ?? '…'} flags) and their timers. Real data is never touched.
        </p>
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

      {sched && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="font-semibold">Scheduling · lead times</p>
          <p className="text-xs text-gray-600 mt-1 mb-3">Working days before dispatch each stage is due. Drives backward-scheduled task due dates for new jobs.</p>

          <div className="grid grid-cols-5 gap-2 mb-4">
            {(['milling', 'sieving', 'packing', 'dispatch', 'inbound'] as const).map((k) => (
              <label key={k} className="text-center border border-gray-200 rounded-lg p-2">
                <span className="block text-xs font-medium capitalize">{k}</span>
                <span className="text-gray-400">−</span>
                <input type="number" min={0} max={30} value={sched.leadTimeOffsetDays[k]}
                  onChange={(e) => setSched({ ...sched, leadTimeOffsetDays: { ...sched.leadTimeOffsetDays, [k]: Number(e.target.value) } })}
                  className="w-12 border border-gray-200 rounded text-center" />
              </label>
            ))}
          </div>

          <p className="text-xs font-medium mb-1">Weekly off-days</p>
          <div className="flex gap-1.5 mb-4 flex-wrap">
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => {
              const on = sched.weeklyOffDays.includes(i)
              return (
                <button key={d} onClick={() => setSched({ ...sched, weeklyOffDays: on ? sched.weeklyOffDays.filter((x) => x !== i) : [...sched.weeklyOffDays, i] })}
                  className={`px-3 py-1.5 rounded-lg text-xs border ${on ? 'bg-red-50 border-red-200 text-red-600 font-semibold' : 'bg-white border-gray-200 text-gray-500'}`}>{d}</button>
              )
            })}
          </div>

          <p className="text-xs font-medium mb-1">Holidays ({sched.holidays.length})</p>
          <div className="space-y-1 max-h-48 overflow-y-auto mb-2">
            {sched.holidays.slice().sort().map((h) => (
              <div key={h} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-1.5 text-sm">
                <span className="font-medium tabular-nums">{h}</span>
                <button onClick={() => setSched({ ...sched, holidays: sched.holidays.filter((x) => x !== h) })} className="ml-auto text-gray-400">✕</button>
              </div>
            ))}
            {sched.holidays.length === 0 && <p className="text-sm text-gray-400">None.</p>}
          </div>
          <div className="flex gap-2 mb-4">
            <input type="date" value={newHol} onChange={(e) => setNewHol(e.target.value)} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            <button onClick={() => { if (newHol && !sched.holidays.includes(newHol)) { setSched({ ...sched, holidays: [...sched.holidays, newHol] }); setNewHol('') } }}
              className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 text-sm">+ Add</button>
          </div>

          <button onClick={saveSched} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Save scheduling settings</button>
        </div>
      )}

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
