import { useEffect, useState } from 'react'
import {
  getRawStock, getLots, closeLot, adjustLot, adjustMaterial,
  type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus,
} from './api'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { useAuth } from '../auth/AuthContext'
import { LotInspection } from './LotInspection'
import { toCsv, downloadCsv, csvStamp, kg2, CsvButton } from '../lib/csv'
import { expiryLevel, expiryLabel, EXPIRY_PILL } from '../lib/expiry'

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
  const [warnDays, setWarnDays] = useState(14)
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // One adjust form. Target is either an existing lot ("lot:<lotId>") or a grain with no lot to seed ("mat:<materialId>").
  const [adjTarget, setAdjTarget] = useState('')
  const [adjDelta, setAdjDelta] = useState('')
  const [adjReason, setAdjReason] = useState(ADJUST_REASONS[0].key as string)
  // Optional ₹/unit for seeded opening stock. Blank ⇒ valuation falls back to the master price.
  const [adjCost, setAdjCost] = useState('')
  const [okAdj, setOkAdj] = useState<string | null>(null)

  const load = async () => {
    try {
      // Raw Materials = grain only. Additives + repack items live under Intermediate Goods.
      const [s, l] = await Promise.all([getRawStock('category=grain'), getLots(undefined, 'category=grain')])
      setMaterials(s.items); setLots(l.items)
      if (l.expiryWarnDays != null) setWarnDays(l.expiryWarnDays)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
  useEffect(() => { load() }, [])

  // One handler. An existing-lot target adjusts that lot; a grain-with-no-lot target seeds it via the
  // material endpoint, which mints a fresh "lot 0" for the grain.
  const submitAdjust = async () => {
    setErr(null); setOkAdj(null)
    const d = Number(adjDelta)
    if (!adjTarget || !Number.isFinite(d) || d === 0) { setErr('Pick a lot or grain and a non-zero ± qty.'); return }
    setSaving(true)
    try {
      if (adjTarget.startsWith('mat:')) {
        const materialId = adjTarget.slice(4)
        const name = materials.find(m => m._id === materialId)?.name ?? 'grain'
        const c = Number(adjCost)
        await adjustMaterial(materialId, d, adjReason, Number.isFinite(c) && c > 0 ? c : undefined)
        setOkAdj(`Recorded ${d > 0 ? '+' : ''}${kg2(d)} to ${name} (new lot 0).`)
      } else {
        const lotId = adjTarget.slice(4)
        await adjustLot(lotId, d, adjReason)
        setOkAdj(`Recorded ${d > 0 ? '+' : ''}${kg2(d)} to lot ${lotId}.`)
      }
      setAdjTarget(''); setAdjDelta(''); setAdjCost(''); setAdjReason(ADJUST_REASONS[0].key)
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
      { header: 'Vendor', value: l => l.vendorName ?? '' },
      { header: 'Received', value: l => l.receivedAt?.slice(0, 10) ?? '' },
      { header: 'Inspected', value: l => l.inspectedAt?.slice(0, 10) ?? '' },
      { header: 'Expiry', value: l => l.expiresAt?.slice(0, 10) ?? '' },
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
      <p className="text-xs text-gray-500">Stock comes in by receiving a purchase order on the <a href="/purchasing?type=raw" className="text-blue-600">Add/Update Stock</a> page — each receipt creates a lot here. Use the forms below to correct counts.</p>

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
        {lots.map(l => {
          const exLevel = expiryLevel(l.expiresAt, warnDays)
          return (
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
                {/* Provenance the original /raw-materials page never surfaced despite shipping it. */}
                <p className="text-[11px] text-gray-400">
                  {l.vendorName ? `vendor ${l.vendorName}` : 'vendor —'}
                  {l.receivedAt ? ` · inwarded ${l.receivedAt.slice(0, 10)}` : ''}
                  {l.inspectedAt ? ` · inspected ${l.inspectedAt.slice(0, 10)}${l.inspectedByName ? ` by ${l.inspectedByName}` : ''}` : ''}
                  {` · expiry ${l.expiresAt ? l.expiresAt.slice(0, 10) : '—'}`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {exLevel && exLevel !== 'ok' && (
                  <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${EXPIRY_PILL[exLevel]}`}>{expiryLabel(l.expiresAt, exLevel)}</span>
                )}
                <LotPill status={l.status} />
                {l.status === 'open' && (
                  <button onClick={() => onClose(l._id)} disabled={saving} className="text-xs text-red-600 disabled:opacity-40">Close</button>
                )}
              </div>
            </div>
            <LotInspection lot={l} orgId={orgId} onDone={load} />
          </div>
          )
        })}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust stock</p>
        <p className="text-[11px] text-gray-400">Add or deduct against an existing lot, or seed a grain that has no stock yet (a fresh “lot 0” is created for it).</p>
        <select value={adjTarget} onChange={e => { setAdjTarget(e.target.value); setOkAdj(null) }}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select lot or grain…</option>
          {/* open + exhausted lots are adjustable (an over-drawn lot goes exhausted, may be negative, and
              must stay correctable). Grouped by grain so same-grain lots cluster — avoids the wrong-grain slip.
              Grains with no adjustable lot get a single "new lot (0)" entry that seeds them. */}
          {(() => {
            const adjustable = lots.filter(l => l.status === 'open' || l.status === 'exhausted')
            const groups = new Map<string, { name: string; lots: GrainLot[] }>()
            for (const l of adjustable) {
              const key = l.rawMaterialId || l.varietyKey || l.materialName
              if (!groups.has(key)) groups.set(key, { name: l.materialName, lots: [] })
              groups.get(key)!.lots.push(l)
            }
            const withLots = new Set(adjustable.map(l => l.rawMaterialId))
            const noLot = materials.filter(m => !withLots.has(m._id)).sort((a, b) => a.name.localeCompare(b.name))
            return (
              <>
                {[...groups.values()].sort((a, b) => a.name.localeCompare(b.name)).map(g => (
                  <optgroup key={g.name} label={g.name}>
                    {[...g.lots].sort((a, b) => a.lotId.localeCompare(b.lotId)).map(l => (
                      <option key={l._id} value={`lot:${l.lotId}`}>{l.lotId} (rem {Math.round(l.remaining)}{l.status === 'exhausted' ? ', empty' : ''})</option>
                    ))}
                  </optgroup>
                ))}
                {noLot.length > 0 && (
                  <optgroup label="Grains with no lot — seed a new lot 0">
                    {noLot.map(m => <option key={m._id} value={`mat:${m._id}`}>{m.name} — new lot 0</option>)}
                  </optgroup>
                )}
              </>
            )
          })()}
        </select>
        <div className="flex gap-2">
          <input type="number" value={adjDelta} onChange={e => { setAdjDelta(e.target.value); setOkAdj(null) }}
            placeholder="± qty" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          {/* Cost applies only when seeding a grain's lot 0 — an existing lot already carries its own. */}
          {adjTarget.startsWith('mat:') && (
            <input type="number" min={0} step="0.01" value={adjCost} onChange={e => setAdjCost(e.target.value)}
              placeholder="₹/unit" title="What this stock cost. Blank uses the material's set price."
              className="w-28 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums" />
          )}
          <select value={adjReason} onChange={e => setAdjReason(e.target.value)}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        {okAdj && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {okAdj}</p>}
        <button onClick={submitAdjust} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Record adjustment'}</button>
      </div>
    </div>
  )
}
