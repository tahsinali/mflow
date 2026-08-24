import { useEffect, useState } from 'react'
import {
  getRawStock, getLots, closeLot,
  type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus,
} from './api'
import { useAuth } from '../auth/AuthContext'
import { LotInspection } from './LotInspection'
import { toCsv, downloadCsv, csvStamp, kg2, CsvButton } from '../lib/csv'
import { expiryLevel, expiryLabel, EXPIRY_PILL } from '../lib/expiry'
import { ReconcilePanel } from '../stock/ReconcilePanel'
import type { ReconcileItem } from '../stock/reconcile'

function StatusPill({ status }: { status: StockStatus }) {
  const map: Record<StockStatus, string> = {
    ok: 'bg-surface-alt text-ink-soft', amber: 'bg-warn-soft text-warn',
    red: 'bg-bad-soft text-bad', out: 'bg-bad-soft text-bad font-bold',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}
function LotPill({ status }: { status: LotStatus }) {
  const map: Record<LotStatus, string> = {
    open: 'bg-good-soft text-good', exhausted: 'bg-surface-alt text-ink-soft',
    closed: 'bg-surface-alt text-ink-faint', quarantined: 'bg-warn-soft text-warn',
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

  const load = async () => {
    try {
      // Raw Materials = grain only. Additives + repack items live under Intermediate Goods.
      const [s, l] = await Promise.all([getRawStock('category=grain'), getLots(undefined, 'category=grain')])
      setMaterials(s.items); setLots(l.items)
      if (l.expiryWarnDays != null) setWarnDays(l.expiryWarnDays)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
  useEffect(() => { load() }, [])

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
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Raw Materials Stock</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportStockCsv} label="Stock CSV" disabled={materials.length === 0} />
          <CsvButton onClick={exportLotsCsv} label="Lots CSV" disabled={lots.length === 0} />
        </div>
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}
      <p className="text-xs text-ink-soft">Stock comes in by receiving a purchase order on the <a href="/purchasing?type=raw" className="text-accent">Add/Update Stock</a> page — each receipt creates a lot here. Use the forms below to correct counts.</p>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-ink-soft">On hand</p>
        {materials.length === 0 && <p className="text-sm text-ink-faint">No raw materials yet.</p>}
        {materials.map(m => (
          <div key={m._id} className="flex justify-between items-center py-2 border-t first:border-t-0">
            <div>
              <p className="text-sm font-medium text-ink">{m.name} <span className="text-xs text-ink-faint">{m.varietyKey}</span></p>
              <p className="text-[11px] text-ink-faint">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold}</p>
            </div>
            <div className="flex items-center gap-2">
              <span className={`text-lg font-bold ${m.onHand < 0 ? 'text-bad' : ''}`}>{Math.round(m.onHand)}</span>
              <span className="text-xs text-ink-faint">{m.unit}</span>
              <StatusPill status={m.status} />
            </div>
          </div>
        ))}
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-ink-soft">Lots</p>
        {lots.length === 0 && <p className="text-sm text-ink-faint">No lots yet.</p>}
        {lots.map(l => {
          const exLevel = expiryLevel(l.expiresAt, warnDays)
          return (
          <div key={l._id} className="py-2 border-t first:border-t-0">
            <div className="flex justify-between items-center">
              <div>
                <p className="text-sm font-medium text-ink">{l.lotId} <span className="text-xs text-ink-faint">{l.materialName}</span></p>
                <p className="text-[11px] text-ink-faint">
                  recv {Math.round(l.qtyReceived)} · remaining {Math.round(l.remaining)}
                  {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                  {l.qc?.moisture != null ? ` · moist ${l.qc.moisture}` : ''}
                  {l.qc?.foreignMatter != null ? ` · foreign ${l.qc.foreignMatter}` : ''}
                </p>
                {/* Provenance the original /raw-materials page never surfaced despite shipping it. */}
                <p className="text-[11px] text-ink-faint">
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
                  <button onClick={() => onClose(l._id)} disabled={saving} className="text-xs text-bad disabled:opacity-40">Close</button>
                )}
              </div>
            </div>
            <LotInspection lot={l} orgId={orgId} onDone={load} />
          </div>
          )
        })}
      </div>

      <ReconcilePanel category="raw" title="Reconcile grain to physical count"
        items={materials.map((m): ReconcileItem => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
        onDone={load} />
    </div>
  )
}
