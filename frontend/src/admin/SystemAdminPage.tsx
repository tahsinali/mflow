import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

type Sched = { leadTimeOffsetDays: { milling: number; sieving: number; packing: number; dispatch: number; inbound: number }; weeklyOffDays: number[]; holidays: string[]; runHorizonDays: number }

const DEMO_ORG = 'millstory-demo'

export default function SystemAdminPage() {
  const { user } = useAuth()
  const isDemo = user?.orgId === DEMO_ORG
  type TestDataCounts = {
    jobs: number; tasks: number; subLots: number; packTallies: number; millRuns: number
    ledgers: number; flags: number; challans: number
  }
  const [stats, setStats] = useState<TestDataCounts | null>(null)
  const [confirm, setConfirm] = useState<'purge' | 'golive' | 'resetdemo' | null>(null)
  const [resetting, setResetting] = useState(false)
  const [interval, setIntervalMin] = useState<number | ''>('')
  const [savedInterval, setSavedInterval] = useState<number | null>(null)
  const [savingInterval, setSavingInterval] = useState(false)
  const [intervalError, setIntervalError] = useState<string | null>(null)
  const [sched, setSched] = useState<Sched | null>(null)
  const [newHol, setNewHol] = useState('')

  const load = async () => {
    setStats(await apiGet('/admin/test-data-stats'))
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
  const resetDemo = async () => {
    setResetting(true)
    try {
      await apiPost('/admin/reset-demo')
      setConfirm(null)
      alert('Demo reset to baseline. Reload any open tabs to see fresh jobs.')
    } catch {
      alert("Couldn't reset the demo — check your permissions and try again.")
    } finally { setResetting(false) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">System Admin (Plant Manager)</h1>
      <p className="text-xs text-gray-400 -mt-2">{user?.email}</p>

      {isDemo && (
        <div className="bg-indigo-50 border-l-4 border-l-indigo-400 rounded-lg p-4">
          <p className="font-semibold text-indigo-800">Demo tenant</p>
          <p className="text-xs text-gray-600 mt-1">
            Resets the demo to its scripted baseline — wipes everything you've clicked through and re-seeds the snapshot jobs, live jobs, challan and flags. Numbering restarts. Only affects the demo org.
          </p>
          <button onClick={() => setConfirm('resetdemo')} disabled={resetting}
            className="mt-2 w-full bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-medium disabled:opacity-50">
            {resetting ? 'Resetting…' : 'Reset demo data'}</button>
        </div>
      )}

      <div className="bg-amber-50 border-l-4 border-l-amber-400 rounded-lg p-4">
        <p className="font-semibold text-amber-800">Mode: PILOT</p>
        <p className="text-xs text-gray-600">All new jobs are auto-marked as test data.</p>
        <button onClick={() => setConfirm('golive')} className="mt-2 w-full border border-amber-300 text-amber-800 rounded-lg py-2 text-sm font-medium">Go live (real data) →</button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Purge test data</p>
        <p className="text-xs text-gray-600 mt-1">
          Deletes test production runs ({stats?.jobs ?? '…'} jobs · {stats?.tasks ?? '…'} tasks · {stats?.subLots ?? '…'} sub-lots · {stats?.packTallies ?? '…'} tallies · {stats?.millRuns ?? '…'} mill runs · {stats?.ledgers ?? '…'} ledger entries · {stats?.flags ?? '…'} flags · {stats?.challans ?? '…'} challans) and their timers.
        </p>
        <p className="text-xs text-gray-500 mt-1">
          Master &amp; config data is never touched — vendors, packing materials, BOMs, material POs, ingested POs, stock adjustments, drivers and trucks all survive.
        </p>
        <button onClick={() => setConfirm('purge')} className="mt-2 w-full bg-red-600 text-white rounded-lg py-2.5 text-sm font-medium">Purge test data</button>
      </div>

      {confirm && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm">
          <p className="text-red-700">{
            confirm === 'purge' ? `Delete ${stats?.jobs ?? 0} test jobs? Cannot be undone.`
              : confirm === 'resetdemo' ? 'Reset the demo to baseline? Your current demo progress will be wiped.'
                : 'Switch to LIVE? New jobs become real & protected. One-way.'
          }</p>
          <div className="grid grid-cols-2 gap-2 mt-2">
            <button
              onClick={confirm === 'purge' ? purge : confirm === 'resetdemo' ? resetDemo : goLive}
              disabled={resetting}
              className="bg-red-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">
              {resetting ? 'Resetting…' : 'Yes, proceed'}</button>
            <button onClick={() => setConfirm(null)} disabled={resetting} className="border rounded-lg py-2 text-sm disabled:opacity-50">Cancel</button>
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

          <div className="flex items-center gap-3 border border-gray-200 rounded-lg p-2 mb-4">
            <div className="flex-1">
              <span className="block text-xs font-medium">Production run horizon</span>
              <span className="text-[11px] text-gray-500">Orders due within this many days fold into the current milling/sieving run; later orders show as “Coming up”.</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <input type="number" min={1} max={30} value={sched.runHorizonDays}
                onChange={(e) => setSched({ ...sched, runHorizonDays: Number(e.target.value) })}
                className="w-14 border border-gray-200 rounded text-center py-1" />
              <span className="text-xs text-gray-500">days</span>
            </div>
          </div>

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
    </div>
  )
}
