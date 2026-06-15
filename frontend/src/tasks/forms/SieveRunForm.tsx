import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiPatch, apiDelete } from '../../api/client'

interface SubLot {
  _id: string
  index: number
  drumCount: number
  quality: 'normal' | 'coarse' | 'fine'
  notes: string
  status: string
}

const QUALITIES: Array<'normal' | 'coarse' | 'fine'> = ['normal', 'coarse', 'fine']

export default function SieveRunForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [lotSize, setLotSize] = useState(2)
  const [kgPerDrum, setKgPerDrum] = useState(0)
  const [totalToSieve, setTotalToSieve] = useState<number | null>(null)
  const [lots, setLots] = useState<SubLot[]>([])
  const [editing, setEditing] = useState<string | null>(null) // sub-lot _id, or 'new', or null
  const [drumCount, setDrumCount] = useState<number | ''>('')
  const [quality, setQuality] = useState<'normal' | 'coarse' | 'fine'>('normal')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)

  const loadLots = () => { if (jobId) apiGet<SubLot[]>(`/sublots?jobId=${jobId}`).then(setLots).catch(() => {}) }
  useEffect(() => {
    if (productKey) apiGet<{ lotSizeDrums?: number; kgPerDrum?: number }>(`/product-config/${productKey}`)
      .then(c => { setLotSize(c.lotSizeDrums ?? 2); setKgPerDrum(c.kgPerDrum ?? 0) }).catch(() => {})
    if (jobId) apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${jobId}`)
      .then(tasks => {
        const hopper = tasks.find(t => t.taskType === 'miller_log_hopper_input')
        if (typeof hopper?.completionData?.totalKg === 'number') setTotalToSieve(hopper.completionData.totalKg as number)
      }).catch(() => {})
    loadLots()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productKey, jobId])

  const startAdd = () => { setEditing('new'); setDrumCount(lotSize); setQuality('normal'); setNotes('') }
  const startEdit = (l: SubLot) => { setEditing(l._id); setDrumCount(l.drumCount); setQuality(l.quality); setNotes(l.notes) }
  const valid = drumCount !== '' && Number(drumCount) > 0

  const save = async () => {
    if (!valid) return
    setBusy(true)
    try {
      const body = { drumCount: Number(drumCount), quality, notes: notes.trim() }
      if (editing === 'new') await apiPost('/sublots', { jobId, ...body })
      else await apiPatch(`/sublots/${editing}`, body)
      setEditing(null); loadLots()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const del = async (id: string) => {
    if (!window.confirm('Delete this sub-lot?')) return
    setBusy(true)
    try { await apiDelete(`/sublots/${id}`); loadLots() } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const totalDrums = lots.reduce((s, l) => s + l.drumCount, 0)
  const sievedKg = totalDrums * kgPerDrum
  const remaining = totalToSieve !== null ? totalToSieve - sievedKg : null // can go negative
  const overflow = totalToSieve !== null && remaining! < 0
  const barPct = totalToSieve && totalToSieve > 0 ? Math.min(100, (sievedKg / totalToSieve) * 100) : 0

  // On complete, sanity-check sieved flour vs the job's finished-flour target — warn (don't block)
  // if they differ by more than 5%, so the siever double-checks drum counts before finishing.
  const target = typeof task.jobId?.qty === 'number' ? task.jobId.qty : null
  const handleComplete = () => {
    if (target && target > 0 && kgPerDrum > 0) {
      const diffPct = Math.abs(sievedKg - target) / target * 100
      if (diffPct > 5 && !window.confirm(
        `Sieved flour ≈ ${sievedKg.toFixed(0)} kg but the job target is ${target.toFixed(0)} kg (${diffPct.toFixed(0)}% off). ` +
        `Please double-check the drum counts before completing.\n\nComplete anyway?`)) return
    }
    onSubmit({ subLotCount: lots.length, totalDrums, sievedKg, method: 'sieve_run_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      {totalToSieve !== null ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Sieved <b className="text-gray-900">{sievedKg.toFixed(0)} kg</b> of {totalToSieve.toFixed(0)} kg</span>
            <span className={overflow ? 'text-red-600 font-medium' : 'text-gray-500'}>
              {overflow ? `over by ${Math.abs(remaining!).toFixed(0)} kg` : `${remaining!.toFixed(0)} kg left`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${overflow ? 'bg-red-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
          {overflow && (
            <p className="text-xs text-red-700 mt-2">
              ⚠ Sieved exceeds grain input by {Math.abs(remaining!).toFixed(0)} kg. Grain may be under-logged
              (milled off-system?) or a sub-lot is wrong. Not blocked — flag for the QM.
            </p>
          )}
        </div>
      ) : (
        <p className="text-xs text-gray-400">Total to sieve not available (miller hopper input not logged).</p>
      )}

      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-gray-500">Sub-lots ({lots.length} · {totalDrums} drums)</p>
        {editing === null && <button type="button" onClick={startAdd} className="text-sm text-blue-600">+ Add sub-lot</button>}
      </div>

      {lots.map(l => (
        <div key={l._id} className="flex items-center justify-between border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <span>#{l.index} · {l.drumCount} drums · <span className={l.quality === 'normal' ? 'text-gray-700' : 'text-amber-700'}>{l.quality}</span>{l.notes ? ` · ${l.notes}` : ''}</span>
          {editing === null && (
            <span className="flex gap-3">
              <button type="button" onClick={() => startEdit(l)} className="text-xs text-blue-600">edit</button>
              <button type="button" onClick={() => del(l._id)} className="text-xs text-red-600">delete</button>
            </span>
          )}
        </div>
      ))}

      {editing !== null && (
        <div className="border border-blue-200 bg-blue-50/40 rounded-lg p-3 space-y-2">
          <label className="block text-xs text-gray-600">Drums in this sub-lot
            <input type="number" step="1" min="1" value={drumCount}
              onChange={e => setDrumCount(e.target.value === '' ? '' : Number(e.target.value))}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <div>
            <p className="text-xs text-gray-600 mb-1">Flour quality</p>
            <div className="grid grid-cols-3 gap-2">
              {QUALITIES.map(q => (
                <button type="button" key={q} onClick={() => setQuality(q)}
                  className={`rounded-lg py-2 text-sm border capitalize ${quality === q ? (q === 'normal' ? 'bg-green-600 text-white border-green-600' : 'bg-amber-600 text-white border-amber-600') : 'border-gray-200'}`}>{q}</button>
              ))}
            </div>
          </div>
          {quality !== 'normal' && (
            <label className="block text-xs text-gray-600">Notes (optional)
              <input value={notes} onChange={e => setNotes(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={save} disabled={busy || !valid} className="bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">{busy ? 'Saving…' : 'Save sub-lot'}</button>
            <button onClick={() => setEditing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
          </div>
        </div>
      )}

      <button onClick={handleComplete}
        disabled={loading || editing !== null}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Sieve Run'}
      </button>
    </div>
  )
}
