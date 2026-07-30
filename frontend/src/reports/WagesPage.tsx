import { useCallback, useEffect, useState } from 'react'
import { fetchWages, addWage, updateWage, type WageRow } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

// Plant-manager/accountant worker-wage register: the monthly labour pool `computeMis` allocates by
// units produced. One row per worker per effective month — editing wage/active takes effect from
// that month forward (a new effectiveMonth row, not a retroactive edit, is how a rate change is
// modelled). Pure ₹ — the API 403s for non-money roles.
export default function WagesPage() {
  const [month, setMonth] = useState(thisMonth())
  const [wages, setWages] = useState<WageRow[]>([])
  const [pool, setPool] = useState(0)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editWage, setEditWage] = useState('')

  const [newName, setNewName] = useState('')
  const [newWage, setNewWage] = useState('')
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    setErr(null)
    try {
      const r = await fetchWages(month)
      setWages(r.wages); setPool(r.pool)
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message) ? 'Worker Wages is visible to the plant manager only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); load() }, [load])

  const startEdit = (w: WageRow) => { setEditingId(w._id); setEditWage(String(w.monthlyWage)) }
  const cancelEdit = () => { setEditingId(null); setEditWage('') }
  const saveEdit = async (id: string) => {
    setBusy(id)
    try { await updateWage(id, { monthlyWage: Number(editWage) || 0 }); setEditingId(null); await load() }
    catch { /* keep */ } finally { setBusy(null) }
  }
  const toggleActive = async (w: WageRow) => {
    setBusy(w._id)
    try { await updateWage(w._id, { active: !w.active }); await load() }
    catch { /* keep */ } finally { setBusy(null) }
  }

  const submitAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newName.trim() || !newWage) return
    setAdding(true)
    try {
      await addWage(newName.trim(), Number(newWage) || 0, month)
      setNewName(''); setNewWage('')
      await load()
    } catch { /* keep */ } finally { setAdding(false) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-gray-900">Worker Wages</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-3">
        <h1 className="font-semibold text-gray-900">Worker Wages</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)}
          className="border border-gray-200 rounded-lg px-2 py-1 text-sm" />
      </div>

      {/* Pool total — this is what computeMis allocates across jobs by units produced. */}
      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-[11px] text-gray-400 leading-tight">Active labour pool for {month}</p>
        <p className="text-lg font-semibold tabular-nums text-gray-900">{rupees(pool)}</p>
      </div>

      {/* Add form */}
      <form onSubmit={submitAdd} className="bg-white rounded-lg p-4 shadow-sm flex flex-wrap gap-2 items-end">
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-gray-400">Worker name</label>
          <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="e.g. Ramesh Kumar"
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm w-48" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-gray-400">Monthly wage (₹)</label>
          <input type="number" value={newWage} onChange={e => setNewWage(e.target.value)} placeholder="0"
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm w-32 text-right tabular-nums" />
        </div>
        <button type="submit" disabled={adding || !newName.trim() || !newWage}
          className="bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
          {adding ? 'Adding…' : `Add for ${month}`}</button>
      </form>

      {/* List */}
      <div className="bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100"><p className="text-sm font-medium text-gray-700">Workers · {month}</p></div>
        <div className="divide-y divide-gray-100">
          {wages.length === 0 && <p className="px-4 py-6 text-sm text-gray-400 text-center">No wage entries for this month yet.</p>}
          {wages.map(w => (
            <div key={w._id} className="px-4 py-2.5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className={`text-sm truncate ${w.active ? 'text-gray-800' : 'text-gray-400 line-through'}`}>{w.workerName}</p>
                {editingId === w._id ? (
                  <div className="flex items-center gap-2 mt-1">
                    <span className="text-xs text-gray-400">₹</span>
                    <input type="number" value={editWage} onChange={e => setEditWage(e.target.value)}
                      className="w-28 border border-gray-200 rounded-lg px-2 py-1 text-xs text-right tabular-nums" />
                    <button onClick={() => saveEdit(w._id)} disabled={busy === w._id}
                      className="text-xs bg-teal-600 text-white rounded-lg px-2 py-1 disabled:opacity-40">Save</button>
                    <button onClick={cancelEdit} className="text-xs border border-gray-200 rounded-lg px-2 py-1 text-gray-600">Cancel</button>
                  </div>
                ) : (
                  <p className="text-[11px] text-gray-400">{rupees(w.monthlyWage)}/month {!w.active && '· inactive'}</p>
                )}
              </div>
              {editingId !== w._id && (
                <>
                  <button onClick={() => startEdit(w)} disabled={busy === w._id}
                    className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 disabled:opacity-40">
                    Edit</button>
                  <button onClick={() => toggleActive(w)} disabled={busy === w._id}
                    className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${w.active ? 'border border-gray-200 text-gray-600' : 'bg-teal-600 text-white'}`}>
                    {busy === w._id ? '…' : w.active ? 'Deactivate' : 'Activate'}</button>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
