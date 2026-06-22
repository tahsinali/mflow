import { useEffect, useState } from 'react'
import { getRawStock, getLots, type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus } from './api'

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
  const [materials, setMaterials] = useState<RawMaterialStock[]>([])
  const [lots, setLots] = useState<GrainLot[]>([])
  const [err, setErr] = useState<string | null>(null)

  const load = async () => {
    try {
      const [s, l] = await Promise.all([getRawStock(), getLots()])
      setMaterials(s.items); setLots(l.items)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
  useEffect(() => { load() }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Raw Materials Stock</h1>
      {err && <p className="text-xs text-red-600">{err}</p>}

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
              <span className="text-lg font-bold">{Math.round(m.onHand)}</span>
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
          <div key={l._id} className="flex justify-between items-center py-2 border-t first:border-t-0">
            <div>
              <p className="text-sm font-medium text-gray-900">{l.lotId} <span className="text-xs text-gray-400">{l.materialName}</span></p>
              <p className="text-[11px] text-gray-400">
                recv {Math.round(l.qtyReceived)} · remaining {Math.round(l.remaining)}
                {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                {l.qc?.moisture != null ? ` · moist ${l.qc.moisture}` : ''}
              </p>
            </div>
            <LotPill status={l.status} />
          </div>
        ))}
      </div>
    </div>
  )
}
