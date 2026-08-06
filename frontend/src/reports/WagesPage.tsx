import { useCallback, useEffect, useState } from 'react'
import { fetchWages, fetchWageWorkers, addWage, updateWage, type WageRow, type WageWorker } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

// Plant-manager/accountant worker-wage register. Two consumers: the monthly labour pool that
// `computeMis` allocates by units produced, and payroll — which computes every deduction and every
// overtime hour from these numbers.
//
// A row belongs to a WORKER (a Firebase uid), picked from the org's users — not a typed name. A
// typed name cannot be joined to the punches that earn the wage, which is why payroll couldn't be
// built against the old shape.
//
// `effectiveMonth` means "applies from this month onward". A row shown as *inherited* is the rate
// carried forward from an earlier month; saving a new value for it writes a row for the VIEWED
// month rather than editing the older one, so months already paid are never rewritten underneath.
export default function WagesPage() {
  const [month, setMonth] = useState(thisMonth())
  const [wages, setWages] = useState<WageRow[]>([])
  const [workers, setWorkers] = useState<WageWorker[]>([])
  const [pool, setPool] = useState(0)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editWage, setEditWage] = useState('')
  const [editHours, setEditHours] = useState('')

  const [newUserId, setNewUserId] = useState('')
  const [newWage, setNewWage] = useState('')
  const [newHours, setNewHours] = useState('8')
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    setErr(null)
    try {
      const [r, w] = await Promise.all([fetchWages(month), fetchWageWorkers()])
      setWages(r.wages); setPool(r.pool); setWorkers(w.workers)
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message) ? 'Worker Wages is visible to the plant manager only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); load() }, [load])

  const startEdit = (w: WageRow) => {
    setEditingId(w._id); setEditWage(String(w.monthlyWage)); setEditHours(String(w.dailyHours))
  }
  const cancelEdit = () => { setEditingId(null); setEditWage(''); setEditHours('') }

  const saveEdit = async (row: WageRow) => {
    setBusy(row._id)
    try {
      const wage = Number(editWage) || 0
      const hours = Number(editHours) || 8
      // An inherited rate has no row for this month — PATCHing its _id would rewrite the earlier
      // month it came from, and every month in between.
      if (row.inherited) await addWage(row.userId, wage, month, hours)
      else await updateWage(row._id, { monthlyWage: wage, dailyHours: hours })
      setEditingId(null)
      await load()
    } catch { /* keep */ } finally { setBusy(null) }
  }

  const toggleActive = async (w: WageRow) => {
    setBusy(w._id)
    try { await updateWage(w._id, { active: !w.active }); await load() }
    catch { /* keep */ } finally { setBusy(null) }
  }

  const submitAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newUserId || !newWage) return
    setAdding(true)
    try {
      await addWage(newUserId, Number(newWage) || 0, month, Number(newHours) || 8)
      setNewUserId(''); setNewWage(''); setNewHours('8')
      await load()
    } catch { /* keep */ } finally { setAdding(false) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-gray-900">Worker Wages</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  const onFile = new Set(wages.map(w => w.userId))
  const missing = workers.filter(w => !onFile.has(w.userId))

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-3">
        <h1 className="font-semibold text-gray-900">Worker Wages</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)}
          className="border border-gray-200 rounded-lg px-2 py-1 text-sm" />
      </div>

      {/* Pool total — what computeMis allocates across jobs by units produced. */}
      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-[11px] text-gray-400 leading-tight">Active labour pool for {month}</p>
        <p className="text-lg font-semibold tabular-nums text-gray-900">{rupees(pool)}</p>
      </div>

      {/* A worker with no wage on file is invisible to payroll — surface it here rather than
          letting them silently drop out of a payout run. */}
      {missing.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <p className="text-xs font-medium text-amber-900">
            {missing.length} worker{missing.length > 1 ? 's have' : ' has'} no wage on file
          </p>
          <p className="text-[11px] text-amber-800 mt-0.5">
            {missing.map(m => m.name).join(', ')} — they cannot be paid until a wage is set.
          </p>
        </div>
      )}

      {/* Add form — pick a worker, never type a name. */}
      <form onSubmit={submitAdd} className="bg-white rounded-lg p-4 shadow-sm flex flex-wrap gap-2 items-end">
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-gray-400">Worker</label>
          <select value={newUserId} onChange={e => setNewUserId(e.target.value)}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm w-48 bg-white">
            <option value="">Select a worker…</option>
            {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-gray-400">Monthly wage (₹)</label>
          <input type="number" value={newWage} onChange={e => setNewWage(e.target.value)} placeholder="0"
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm w-32 text-right tabular-nums" />
        </div>
        <div className="flex flex-col gap-1">
          {/* Shift lengths vary per worker, and this is what an overtime hour is divided out of. */}
          <label className="text-[11px] text-gray-400" title="Standard shift length — the basis for the overtime hourly rate">
            Daily hours
          </label>
          <input type="number" step="0.5" min="1" max="24" value={newHours} onChange={e => setNewHours(e.target.value)}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm w-24 text-right tabular-nums" />
        </div>
        <button type="submit" disabled={adding || !newUserId || !newWage}
          className="bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
          {adding ? 'Adding…' : `Set for ${month}`}</button>
      </form>

      {/* List */}
      <div className="bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100"><p className="text-sm font-medium text-gray-700">Workers · {month}</p></div>
        <div className="divide-y divide-gray-100">
          {wages.length === 0 && <p className="px-4 py-6 text-sm text-gray-400 text-center">No wages set for this month yet.</p>}
          {wages.map(w => (
            <div key={w._id} className="px-4 py-2.5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className={`text-sm truncate ${w.active ? 'text-gray-800' : 'text-gray-400 line-through'}`}>
                  {w.userName || w.userId}
                  {w.inherited && (
                    <span className="ml-2 text-[10px] font-normal text-gray-400" title={`Carried forward from ${w.effectiveMonth}`}>
                      from {w.effectiveMonth}
                    </span>
                  )}
                </p>
                {editingId === w._id ? (
                  <div className="flex items-center gap-2 mt-1">
                    <span className="text-xs text-gray-400">₹</span>
                    <input type="number" value={editWage} onChange={e => setEditWage(e.target.value)}
                      className="w-28 border border-gray-200 rounded-lg px-2 py-1 text-xs text-right tabular-nums" />
                    <input type="number" step="0.5" min="1" max="24" value={editHours} onChange={e => setEditHours(e.target.value)}
                      title="Daily hours" className="w-16 border border-gray-200 rounded-lg px-2 py-1 text-xs text-right tabular-nums" />
                    <span className="text-[11px] text-gray-400">h/day</span>
                    <button onClick={() => saveEdit(w)} disabled={busy === w._id}
                      className="text-xs bg-teal-600 text-white rounded-lg px-2 py-1 disabled:opacity-40">Save</button>
                    <button onClick={cancelEdit} className="text-xs border border-gray-200 rounded-lg px-2 py-1 text-gray-600">Cancel</button>
                  </div>
                ) : (
                  <p className="text-[11px] text-gray-400">
                    {rupees(w.monthlyWage)}/month · {w.dailyHours}h/day {!w.active && '· inactive'}
                  </p>
                )}
              </div>
              {editingId !== w._id && (
                <>
                  <button onClick={() => startEdit(w)} disabled={busy === w._id}
                    className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 disabled:opacity-40">
                    Edit</button>
                  {/* Deactivating an inherited row would need a row for this month first — the
                      button is offered only where a real row for the viewed month exists. */}
                  {!w.inherited && (
                    <button onClick={() => toggleActive(w)} disabled={busy === w._id}
                      className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${w.active ? 'border border-gray-200 text-gray-600' : 'bg-teal-600 text-white'}`}>
                      {busy === w._id ? '…' : w.active ? 'Deactivate' : 'Activate'}</button>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
