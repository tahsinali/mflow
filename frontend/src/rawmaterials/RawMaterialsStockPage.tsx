import { useEffect, useState } from 'react'
import {
  getRawStock, getLots, closeLot, adjustLot, adjustMaterial, disposeQuarantine,
  type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus,
} from './api'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { useAuth } from '../auth/AuthContext'
import { ReadingPhotoButton, InspectionPhotoGallery } from '../photos/InspectionPhotos'
import { uploadInspectionPhoto, type InspectionPhoto } from '../photos/inspectionTags'
import { toCsv, downloadCsv, csvStamp, kg2, CsvButton } from '../lib/csv'

function StatusPill({ status }: { status: StockStatus }) {
  const map: Record<StockStatus, string> = {
    ok: 'bg-gray-100 text-gray-600', amber: 'bg-amber-100 text-amber-700',
    red: 'bg-red-100 text-red-700', out: 'bg-red-100 text-red-700 font-bold',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}
function LotPill({ status }: { status: LotStatus }) {
  const map: Record<LotStatus, string> = {
    open: 'bg-green-100 text-green-700', exhausted: 'bg-gray-100 text-gray-500',
    closed: 'bg-gray-100 text-gray-400', quarantined: 'bg-amber-100 text-amber-700',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}

export default function RawMaterialsStockPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [materials, setMaterials] = useState<RawMaterialStock[]>([])
  const [lots, setLots] = useState<GrainLot[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [adj, setAdj] = useState({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [madj, setMadj] = useState({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [okLot, setOkLot] = useState<string | null>(null)
  const [okMat, setOkMat] = useState<string | null>(null)

  const load = async () => {
    try {
      // Raw Materials = grain only. Additives + repack items live under Intermediate Goods.
      const [s, l] = await Promise.all([getRawStock('category=grain'), getLots(undefined, 'category=grain')])
      setMaterials(s.items); setLots(l.items)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
  useEffect(() => { load() }, [])

  const submitAdjust = async () => {
    setErr(null); setOkLot(null)
    const d = Number(adj.delta)
    if (!adj.lotId || !Number.isFinite(d) || d === 0) { setErr('Pick a lot and a non-zero ± qty.'); return }
    setSaving(true)
    const lotLabel = adj.lotId
    try {
      await adjustLot(adj.lotId, d, adj.reason)
      setOkLot(`Recorded ${d > 0 ? '+' : ''}${kg2(d)} to lot ${lotLabel}.`)
      setAdj({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key })
      await load()
    } catch { setErr("Couldn't adjust lot — check your permissions.") } finally { setSaving(false) }
  }
  // Item-level adjustment — works even for a material with no lot / zero stock (backend seeds a
  // per-material adjustment lot). Complements the per-lot correction above.
  const submitMaterialAdjust = async () => {
    setErr(null); setOkMat(null)
    const d = Number(madj.delta)
    if (!madj.materialId || !Number.isFinite(d) || d === 0) { setErr('Pick a material and a non-zero ± qty.'); return }
    setSaving(true)
    const name = materials.find(m => m._id === madj.materialId)?.name ?? 'item'
    try {
      await adjustMaterial(madj.materialId, d, madj.reason)
      setOkMat(`Recorded ${d > 0 ? '+' : ''}${kg2(d)} to ${name}.`)
      setMadj({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key })
      await load()
    } catch { setErr("Couldn't adjust — check your permissions.") } finally { setSaving(false) }
  }
  const onClose = async (id: string) => {
    setErr(null)
    setSaving(true)
    try {
      await closeLot(id, 'manual close')
      await load()
    } catch {
      setErr("Couldn't close lot.")
    } finally {
      setSaving(false)
    }
  }
  // Per-quarantined-lot inspection reading (moisture / foreign matter / evidence photos), keyed by
  // lot doc id. Photos are uploaded as they're taken, so this holds settled Storage URLs.
  type Insp = { moisture: string; foreignMatter: string; photos: InspectionPhoto[] }
  const EMPTY_INSP: Insp = { moisture: '', foreignMatter: '', photos: [] }
  const [insp, setInsp] = useState<Record<string, Insp>>({})
  const setInspField = (id: string, patch: Partial<Insp>) =>
    setInsp(prev => { const cur = prev[id] ?? EMPTY_INSP; return { ...prev, [id]: { ...cur, ...patch } } })
  const onDispose = async (id: string, d: 'release' | 'reject') => {
    setErr(null)
    // A release (pass) must record the moisture reading — HACCP evidence before stock goes available.
    const r = insp[id] ?? EMPTY_INSP
    if (d === 'release' && r.moisture === '') { setErr('Record the moisture reading before releasing this lot.'); return }
    // Photo evidence is mandatory on both outcomes (see the route guard) — say so before the round-trip.
    if (!r.photos.length) { setErr('Take at least one photo of the lot before recording this inspection.'); return }
    setSaving(true)
    try {
      await disposeQuarantine(id, d, {
        moisture: r.moisture === '' ? undefined : Number(r.moisture),
        foreignMatter: r.foreignMatter === '' ? undefined : Number(r.foreignMatter),
        photos: r.photos,
      })
      setInsp(prev => { const n = { ...prev }; delete n[id]; return n })
      await load()
    } catch {
      setErr("Couldn't update lot.")
    } finally {
      setSaving(false)
    }
  }

  const exportStockCsv = () => {
    const csv = toCsv(materials, [
      { header: 'Name', value: m => m.name },
      { header: 'Variety', value: m => m.varietyKey },
      { header: 'Category', value: m => m.category },
      { header: 'Unit', value: m => m.unit },
      { header: 'On-hand', value: m => kg2(m.onHand) },
      { header: 'Status', value: m => m.status },
    ])
    downloadCsv(`raw-materials-stock-${csvStamp()}.csv`, csv)
  }
  const exportLotsCsv = () => {
    const csv = toCsv(lots, [
      { header: 'Lot ID', value: l => l.lotId },
      { header: 'Material', value: l => l.materialName },
      { header: 'Variety', value: l => l.varietyKey ?? '' },
      { header: 'Qty Received', value: l => kg2(l.qtyReceived) },
      { header: 'Remaining', value: l => kg2(l.remaining) },
      { header: 'Status', value: l => l.status },
      { header: 'Supplier Batch Ref', value: l => l.supplierBatchRef ?? '' },
      { header: 'QC Result', value: l => l.qc?.result ?? '' },
      { header: 'Received', value: l => l.receivedAt?.slice(0, 10) ?? '' },
    ])
    downloadCsv(`raw-materials-lots-${csvStamp()}.csv`, csv)
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Raw Materials Stock</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportStockCsv} label="Stock CSV" disabled={materials.length === 0} />
          <CsvButton onClick={exportLotsCsv} label="Lots CSV" disabled={lots.length === 0} />
        </div>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      <p className="text-xs text-gray-500">Stock comes in by receiving a purchase order on the <a href="/raw-materials/po" className="text-blue-600">Add/Update Stock</a> page — each receipt creates a lot here. Use the forms below to correct counts.</p>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">On hand</p>
        {materials.length === 0 && <p className="text-sm text-gray-400">No raw materials yet.</p>}
        {materials.map(m => (
          <div key={m._id} className="flex justify-between items-center py-2 border-t first:border-t-0">
            <div>
              <p className="text-sm font-medium text-gray-900">{m.name} <span className="text-xs text-gray-400">{m.varietyKey}</span></p>
              <p className="text-[11px] text-gray-400">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold}</p>
            </div>
            <div className="flex items-center gap-2">
              <span className={`text-lg font-bold ${m.onHand < 0 ? 'text-red-600' : ''}`}>{Math.round(m.onHand)}</span>
              <span className="text-xs text-gray-400">{m.unit}</span>
              <StatusPill status={m.status} />
            </div>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">Lots</p>
        {lots.length === 0 && <p className="text-sm text-gray-400">No lots yet.</p>}
        {lots.map(l => (
          <div key={l._id} className="py-2 border-t first:border-t-0">
            <div className="flex justify-between items-center">
              <div>
                <p className="text-sm font-medium text-gray-900">{l.lotId} <span className="text-xs text-gray-400">{l.materialName}</span></p>
                <p className="text-[11px] text-gray-400">
                  recv {Math.round(l.qtyReceived)} · remaining {Math.round(l.remaining)}
                  {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                  {l.qc?.moisture != null ? ` · moist ${l.qc.moisture}` : ''}
                  {l.qc?.foreignMatter != null ? ` · foreign ${l.qc.foreignMatter}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <LotPill status={l.status} />
                {l.status === 'open' && (
                  <button onClick={() => onClose(l._id)} disabled={saving} className="text-xs text-red-600 disabled:opacity-40">Close</button>
                )}
              </div>
            </div>
            {l.status === 'quarantined' && (
              <div className="mt-2 bg-amber-50 border border-amber-200 rounded-lg p-2.5 space-y-2">
                <p className="text-[11px] font-medium text-amber-800">Incoming-goods inspection — record the reading before releasing into stock.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input type="number" min={0} step="0.1" value={insp[l._id]?.moisture ?? ''} onChange={e => setInspField(l._id, { moisture: e.target.value })}
                    placeholder="Moisture %" className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white" />
                  <ReadingPhotoButton tag="moisture" photos={insp[l._id]?.photos ?? []} disabled={saving}
                    onChange={p => setInspField(l._id, { photos: p })} upload={f => uploadInspectionPhoto(f, orgId)} />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input type="number" min={0} step="0.1" value={insp[l._id]?.foreignMatter ?? ''} onChange={e => setInspField(l._id, { foreignMatter: e.target.value })}
                    placeholder="Foreign %" className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white" />
                  <ReadingPhotoButton tag="foreignMatter" photos={insp[l._id]?.photos ?? []} disabled={saving}
                    onChange={p => setInspField(l._id, { photos: p })} upload={f => uploadInspectionPhoto(f, orgId)} />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-gray-600">Sample / bags</span>
                  <ReadingPhotoButton tag="sample" photos={insp[l._id]?.photos ?? []} disabled={saving}
                    onChange={p => setInspField(l._id, { photos: p })} upload={f => uploadInspectionPhoto(f, orgId)} />
                </div>
                <InspectionPhotoGallery photos={insp[l._id]?.photos ?? []} disabled={saving}
                  onChange={p => setInspField(l._id, { photos: p })} />
                {!(insp[l._id]?.photos ?? []).length && (
                  <p className="text-[11px] text-amber-800">At least one photo is required to record this inspection.</p>
                )}
                <div className="flex gap-2">
                  <button onClick={() => onDispose(l._id, 'release')} disabled={saving}
                    className="flex-1 bg-green-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">✓ Pass &amp; release</button>
                  <button onClick={() => onDispose(l._id, 'reject')} disabled={saving}
                    className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">✕ Fail &amp; reject</button>
                </div>
              </div>
            )}
            {/* Recorded inspection evidence, read-only once the lot has been disposed. */}
            {l.status !== 'quarantined' && !!l.qc?.photos?.length && (
              <div className="mt-2 border-t border-gray-100 pt-2">
                <p className="mb-1 text-[11px] text-gray-500">
                  Inspection photos{l.inspectedByName ? ` · ${l.inspectedByName}` : ''}
                </p>
                <InspectionPhotoGallery photos={l.qc.photos.map(p => ({ url: p.url, tag: p.tag ?? 'other' }))} disabled />
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust lot stock</p>
        <select value={adj.lotId} onChange={e => setAdj(a => ({ ...a, lotId: e.target.value }))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select lot…</option>
          {/* open + exhausted: an over-drawn lot goes exhausted (may be negative) and must stay adjustable. */}
          {lots.filter(l => l.status === 'open' || l.status === 'exhausted').map(l => (
            <option key={l._id} value={l.lotId}>{l.lotId} · {l.materialName} (rem {Math.round(l.remaining)}{l.status === 'exhausted' ? ', empty' : ''})</option>
          ))}
        </select>
        <div className="flex gap-2">
          <input type="number" value={adj.delta} onChange={e => { setAdj(a => ({ ...a, delta: e.target.value })); setOkLot(null) }}
            placeholder="± qty" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={adj.reason} onChange={e => setAdj(a => ({ ...a, reason: e.target.value }))}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        {okLot && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {okLot}</p>}
        <button onClick={submitAdjust} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Record adjustment'}</button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust item stock (no lot needed)</p>
        <p className="text-[11px] text-gray-400">Set or correct on-hand for any material — including ones with no lot / zero stock yet.</p>
        <select value={madj.materialId} onChange={e => setMadj(a => ({ ...a, materialId: e.target.value }))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select material…</option>
          {materials.map(m => <option key={m._id} value={m._id}>{m.name} (on hand {kg2(m.onHand)}{m.unit ? ` ${m.unit}` : ''})</option>)}
        </select>
        <div className="flex gap-2">
          <input type="number" value={madj.delta} onChange={e => { setMadj(a => ({ ...a, delta: e.target.value })); setOkMat(null) }}
            placeholder="± qty" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={madj.reason} onChange={e => setMadj(a => ({ ...a, reason: e.target.value }))}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        {okMat && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {okMat}</p>}
        <button onClick={submitMaterialAdjust} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Record adjustment'}</button>
      </div>
    </div>
  )
}
