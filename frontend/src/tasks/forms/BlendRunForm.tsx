import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiPatch, apiDelete } from '../../api/client'
import { getLots, getRawStock } from '../../rawmaterials/api'
import type { GrainLot } from '../../rawmaterials/api'

interface SubLot {
  _id: string
  index: number
  drumCount: number
  quality: 'normal' | 'coarse' | 'fine'
  notes: string
  status: string
}

type BlendComp = { kind: 'intermediate' | 'additive'; ref: string; fraction: number }
interface Cfg { lotSizeDrums?: number; kgPerDrum?: number; blendRecipe?: BlendComp[] }
// One declared-lot row per ADDITIVE in the blend recipe — so the operator confirms the actual lot of
// sugar/leaven/etc. they used (HACCP), FEFO-preselected, instead of the system silently assuming FEFO.
interface AddRow { id: string; lotId: string; rawMaterialId: string; name: string }
const receivedMs = (l: GrainLot) => new Date(l.receivedAt ?? 0).getTime()
const fifoSort = (a: GrainLot, b: GrainLot) => receivedMs(a) - receivedMs(b)

const QUALITIES: Array<'normal' | 'coarse' | 'fine'> = ['normal', 'coarse', 'fine']

export default function BlendRunForm({ task, onSubmit, loading, targetOverride }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [lotSize, setLotSize] = useState(2)
  const [kgPerDrum, setKgPerDrum] = useState(0)
  const [lots, setLots] = useState<SubLot[]>([])
  const [editing, setEditing] = useState<string | null>(null) // sub-lot _id, or 'new', or null
  const [drumCount, setDrumCount] = useState<number | ''>('')
  const [quality, setQuality] = useState<'normal' | 'coarse' | 'fine'>('normal')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  // Additive-lot declaration (blends with additive components only).
  const [openLots, setOpenLots] = useState<GrainLot[]>([])
  const [addRows, setAddRows] = useState<AddRow[]>([])

  const loadLots = () => { if (jobId) apiGet<SubLot[]>(`/sublots?jobId=${jobId}`).then(setLots).catch(() => {}) }
  useEffect(() => {
    loadLots()
    if (!productKey) return
    // Config (kg/drum + recipe) + open lots + raw names, so each additive gets a FIFO-preselected row.
    Promise.all([
      apiGet<Cfg>(`/product-config/${productKey}`).catch(() => null),
      getLots('open').then(r => r.items).catch(() => [] as GrainLot[]),
      getRawStock().then(r => r.items).catch(() => [] as { _id: string; name: string }[]),
    ]).then(([c, lots, raws]) => {
      if (c) { setLotSize(c.lotSizeDrums ?? 2); setKgPerDrum(c.kgPerDrum ?? 0) }
      setOpenLots(lots)
      const additives = (c?.blendRecipe ?? []).filter(x => x.kind === 'additive' && x.ref)
      if (additives.length > 0) {
        const names = new Map(raws.map(r => [String(r._id), r.name]))
        setAddRows(additives.map(a => {
          const rmId = String(a.ref)
          const fifo = lots.filter(l => String(l.rawMaterialId) === rmId && l.remaining > 0).sort(fifoSort)[0]
          return { id: crypto.randomUUID(), lotId: fifo ? fifo.lotId : '', rawMaterialId: rmId, name: names.get(rmId) ?? fifo?.materialName ?? 'additive' }
        }))
      } else {
        setAddRows([])
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productKey, jobId])

  const addLotsFor = (rmId: string): GrainLot[] =>
    openLots.filter(l => String(l.rawMaterialId) === rmId && l.remaining > 0).sort(fifoSort)
  const setAddRowLot = (id: string, lotId: string) => setAddRows(prev => prev.map(r => r.id === id ? { ...r, lotId } : r))
  const declaredLots = addRows.filter(r => r.lotId).map(r => ({ lotId: r.lotId, rawMaterialId: r.rawMaterialId }))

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
  const blendedKg = totalDrums * kgPerDrum
  const targetKg = targetOverride ?? task.jobId?.qty
  const target = typeof targetKg === 'number' ? targetKg : null
  const overTarget = target !== null && blendedKg > target
  const barPct = target && target > 0 ? Math.min(100, (blendedKg / target) * 100) : 0
  const draftKg = drumCount !== '' && kgPerDrum > 0 ? Number(drumCount) * kgPerDrum : null

  const handleComplete = () => {
    if (target && target > 0 && kgPerDrum > 0) {
      const diffPct = Math.abs(blendedKg - target) / target * 100
      if (diffPct > 5 && !window.confirm(
        `Blend output ≈ ${blendedKg.toFixed(0)} kg but the job target is ${target.toFixed(0)} kg (${diffPct.toFixed(0)}% off). ` +
        `Please double-check the drum counts before completing.\n\nComplete anyway?`)) return
    }
    onSubmit({ subLotCount: lots.length, totalDrums, blendedKg, method: 'blend_run_form', declaredLots })
  }

  return (
    <div className="space-y-3 mt-2">
      {target && kgPerDrum > 0 ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Blended <b className="text-gray-900">{blendedKg.toFixed(0)} kg</b> of {target.toFixed(0)} kg target</span>
            <span className={overTarget ? 'text-amber-700 font-medium' : 'text-gray-500'}>
              {overTarget ? `over by ${(blendedKg - target).toFixed(0)} kg` : `${(target - blendedKg).toFixed(0)} kg to target`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${overTarget ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
        </div>
      ) : (
        <p className="text-xs text-gray-400">Set kg/drum in Product Config to see kg vs target.</p>
      )}

      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-gray-500">
          Blend output ({lots.length} sub-lots · {totalDrums} drums of mix{kgPerDrum > 0 ? ` · ${blendedKg.toFixed(0)} kg` : ''})
        </p>
        {editing === null && <button type="button" onClick={startAdd} className="text-sm text-blue-600">+ Add sub-lot</button>}
      </div>

      {lots.map(l => (
        <div key={l._id} className="flex items-center justify-between border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <span>#{l.index} · {l.drumCount} drums of mix{kgPerDrum > 0 ? ` (${(l.drumCount * kgPerDrum).toFixed(0)} kg)` : ''} · <span className={l.quality === 'normal' ? 'text-gray-700' : 'text-amber-700'}>{l.quality}</span>{l.notes ? ` · ${l.notes}` : ''}</span>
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
          <label className="block text-xs text-gray-600">Drums of mix in this sub-lot
            <input type="number" step="1" min="1" value={drumCount}
              onChange={e => setDrumCount(e.target.value === '' ? '' : Number(e.target.value))}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          {draftKg !== null && <p className="text-xs text-gray-500">≈ {draftKg.toFixed(0)} kg ({kgPerDrum} kg/drum)</p>}
          <div>
            <p className="text-xs text-gray-600 mb-1">Blend quality</p>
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

      {addRows.length > 0 && (
        <div className="border-t border-gray-100 pt-3">
          <p className="text-xs text-gray-600 mb-1">Additive lots used</p>
          <p className="text-[11px] text-gray-500 mb-1.5">One row per additive in the mix — the oldest (FIFO) lot is pre-selected. Confirm or change the lot you actually used; leave blank if not in stock (it'll draw FIFO).</p>
          <div className="space-y-1.5">
            {addRows.map(row => {
              const opts = addLotsFor(row.rawMaterialId)
              const noStock = opts.length === 0
              return (
                <div key={row.id}>
                  <div className="flex items-center justify-between mb-0.5">
                    <span className="text-[11px] font-semibold text-gray-600 capitalize">{row.name}</span>
                    {noStock && <span className="text-[11px] text-amber-600">no open lot — receive stock</span>}
                  </div>
                  <select
                    value={row.lotId}
                    onChange={e => setAddRowLot(row.id, e.target.value)}
                    className="w-full border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white"
                  >
                    <option value="">{noStock ? '— no lot in stock —' : '— select lot (oldest first) —'}</option>
                    {opts.map((l, i) => (
                      <option key={l._id} value={l.lotId}>
                        {i === 0 ? '▶ ' : ''}{l.lotId} · {l.remaining.toLocaleString()} kg{l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <button onClick={handleComplete}
        disabled={loading || editing !== null}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Blend Run'}
      </button>
    </div>
  )
}
