import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiPatch, apiDelete, apiErrorMessage } from '../../api/client'
import { getLots, getRawStock } from '../../rawmaterials/api'
import type { GrainLot } from '../../rawmaterials/api'

interface SubLot {
  _id: string
  index: number
  kg?: number
  quality: 'normal' | 'coarse' | 'fine'
  notes: string
  status: string
}

type BlendComp = { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number }
interface Cfg { blendRecipe?: BlendComp[] }
// One declared-lot row per ADDITIVE in the blend recipe — so the operator confirms the actual lot of
// sugar/leaven/etc. they used (HACCP), FIFO-preselected, instead of the system silently assuming FIFO.
interface AddRow { id: string; lotId: string; rawMaterialId: string; name: string }
const receivedMs = (l: GrainLot) => new Date(l.receivedAt ?? 0).getTime()
const fifoSort = (a: GrainLot, b: GrainLot) => receivedMs(a) - receivedMs(b)

const QUALITIES: Array<'normal' | 'coarse' | 'fine'> = ['normal', 'coarse', 'fine']

export default function BlendRunForm({ task, onSubmit, loading, targetOverride }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [lots, setLots] = useState<SubLot[]>([])
  const [editing, setEditing] = useState<string | null>(null) // sub-lot _id, or 'new', or null
  const [kg, setKg] = useState<number | ''>('')                // kg of mix in the sub-lot being added/edited
  const [quality, setQuality] = useState<'normal' | 'coarse' | 'fine'>('normal')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')  // surfaces save/delete failures instead of swallowing them
  // Additive-lot declaration (blends with additive components only).
  const [openLots, setOpenLots] = useState<GrainLot[]>([])
  const [addRows, setAddRows] = useState<AddRow[]>([])

  const loadLots = () => { if (jobId) apiGet<SubLot[]>(`/sublots?jobId=${jobId}`).then(setLots).catch(() => {}) }
  useEffect(() => {
    loadLots()
    if (!productKey) return
    // Recipe (additives) + open lots + raw names, so each additive gets a FIFO-preselected row.
    Promise.all([
      apiGet<Cfg>(`/product-config/${productKey}`).catch(() => null),
      getLots('open').then(r => r.items).catch(() => [] as GrainLot[]),
      getRawStock().then(r => r.items).catch(() => [] as { _id: string; name: string }[]),
    ]).then(([c, lts, raws]) => {
      setOpenLots(lts)
      const additives = (c?.blendRecipe ?? []).filter(x => (x.kind === 'additive' || x.kind === 'repack') && x.ref)
      if (additives.length > 0) {
        const names = new Map(raws.map(r => [String(r._id), r.name]))
        setAddRows(additives.map(a => {
          const rmId = String(a.ref)
          const fifo = lts.filter(l => String(l.rawMaterialId) === rmId && l.remaining > 0).sort(fifoSort)[0]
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

  const startAdd = () => { setEditing('new'); setKg(''); setQuality('normal'); setNotes(''); setErr('') }
  const startEdit = (l: SubLot) => { setEditing(l._id); setKg(Math.round(l.kg ?? 0) || ''); setQuality(l.quality); setNotes(l.notes); setErr('') }
  const valid = kg !== '' && Number(kg) > 0

  const save = async () => {
    if (!valid) return
    setBusy(true); setErr('')
    try {
      const body = { kg: Number(kg), quality, notes: notes.trim() }
      if (editing === 'new') await apiPost('/sublots', { jobId, ...body })
      else await apiPatch(`/sublots/${editing}`, body)
      setEditing(null); loadLots()
    } catch (e) { setErr(apiErrorMessage(e)) } finally { setBusy(false) }
  }

  const del = async (id: string) => {
    if (!window.confirm('Delete this sub-lot?')) return
    setBusy(true); setErr('')
    try { await apiDelete(`/sublots/${id}`); loadLots() } catch (e) { setErr(apiErrorMessage(e)) } finally { setBusy(false) }
  }

  const blendedKg = lots.reduce((s, l) => s + (l.kg ?? 0), 0)
  const targetKg = targetOverride ?? task.jobId?.qty
  const target = typeof targetKg === 'number' ? targetKg : null
  const overTarget = target !== null && blendedKg > target
  const barPct = target && target > 0 ? Math.min(100, (blendedKg / target) * 100) : 0

  const handleComplete = () => {
    if (target && target > 0) {
      const diffPct = Math.abs(blendedKg - target) / target * 100
      if (diffPct > 5 && !window.confirm(
        `Blend output ≈ ${blendedKg.toFixed(0)} kg but the job target is ${target.toFixed(0)} kg (${diffPct.toFixed(0)}% off). ` +
        `Please double-check the sub-lot weights before completing.\n\nComplete anyway?`)) return
    }
    onSubmit({ subLotCount: lots.length, blendedKg, method: 'blend_run_form', declaredLots })
  }

  return (
    <div className="space-y-3 mt-2">
      {target ? (
        <div className="bg-surface rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-ink-soft mb-1">
            <span>Blended <b className="text-ink">{blendedKg.toFixed(0)} kg</b> of {target.toFixed(0)} kg target</span>
            <span className={overTarget ? 'text-warn font-medium' : 'text-ink-soft'}>
              {overTarget ? `over by ${(blendedKg - target).toFixed(0)} kg` : `${(target - blendedKg).toFixed(0)} kg to target`}
            </span>
          </div>
          <div className="h-2 bg-surface-alt rounded-full overflow-hidden">
            <div className={`h-full ${overTarget ? 'bg-warn' : 'bg-good'}`} style={{ width: `${barPct}%` }} />
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-ink-soft">
          Blend output ({lots.length} sub-lots · {blendedKg.toFixed(0)} kg)
        </p>
      </div>
      {editing === null && (
        <button type="button" onClick={startAdd}
          className="w-full bg-good-soft text-good border border-good rounded-lg py-2.5 text-sm font-semibold hover:bg-good-soft disabled:opacity-40">
          + Add sub-lot
        </button>
      )}

      {err && <p className="text-xs text-bad bg-bad-soft border border-bad rounded-lg px-3 py-2">{err}</p>}

      {lots.map(l => (
        <div key={l._id} className="flex items-center justify-between border border-line rounded-lg px-3 py-2 text-sm">
          <span>#{l.index} · {(l.kg ?? 0).toFixed(0)} kg of mix · <span className={l.quality === 'normal' ? 'text-ink-soft' : 'text-warn'}>{l.quality}</span>{l.notes ? ` · ${l.notes}` : ''}</span>
          {editing === null && (
            <span className="flex gap-3">
              <button type="button" onClick={() => startEdit(l)} className="text-xs text-accent">edit</button>
              <button type="button" onClick={() => del(l._id)} className="text-xs text-bad">delete</button>
            </span>
          )}
        </div>
      ))}

      {editing !== null && (
        <div className="border border-accent bg-accent-soft/40 rounded-lg p-3 space-y-2">
          <label className="block text-xs text-ink-soft">Kgs of mix in this sub-lot
            <input type="number" step="0.1" min="0" value={kg}
              onChange={e => setKg(e.target.value === '' ? '' : Number(e.target.value))}
              className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
          </label>
          <div>
            <p className="text-xs text-ink-soft mb-1">Blend quality</p>
            <div className="grid grid-cols-3 gap-2">
              {QUALITIES.map(q => (
                <button type="button" key={q} onClick={() => setQuality(q)}
                  className={`rounded-lg py-2 text-sm border capitalize ${quality === q ? (q === 'normal' ? 'bg-good text-white border-good' : 'bg-warn text-white border-warn') : 'border-line'}`}>{q}</button>
              ))}
            </div>
          </div>
          {quality !== 'normal' && (
            <label className="block text-xs text-ink-soft">Notes (optional)
              <input value={notes} onChange={e => setNotes(e.target.value)}
                className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={save} disabled={busy || !valid} className="bg-accent text-white rounded-lg py-2 text-sm disabled:opacity-50">{busy ? 'Saving…' : 'Save sub-lot'}</button>
            <button onClick={() => setEditing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
          </div>
        </div>
      )}

      {addRows.length > 0 && (
        <div className="border-t border-line-soft pt-3">
          <p className="text-xs text-ink-soft mb-1">Additive / repack lots used</p>
          <p className="text-[11px] text-ink-soft mb-1.5">One row per additive in the mix — the oldest (FIFO) lot is pre-selected. Confirm or change the lot you actually used; leave blank if not in stock (it'll draw FIFO).</p>
          <div className="space-y-1.5">
            {addRows.map(row => {
              const opts = addLotsFor(row.rawMaterialId)
              const noStock = opts.length === 0
              return (
                <div key={row.id}>
                  <div className="flex items-center justify-between mb-0.5">
                    <span className="text-[11px] font-semibold text-ink-soft capitalize">{row.name}</span>
                    {noStock && <span className="text-[11px] text-warn">no open lot — receive stock</span>}
                  </div>
                  <select
                    value={row.lotId}
                    onChange={e => setAddRowLot(row.id, e.target.value)}
                    className="w-full border border-line rounded-lg px-2 py-1.5 text-sm bg-surface"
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
        className="w-full bg-good text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Blend Run'}
      </button>
    </div>
  )
}
