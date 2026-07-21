import { useEffect, useState } from 'react'
import { getLots, type GrainLot } from '../rawmaterials/api'
import { LotInspection } from '../rawmaterials/LotInspection'
import { useAuth } from '../auth/AuthContext'

// The quality manager's incoming-goods inspection queue: every quarantined lot — grain AND intermediate
// goods — awaiting an inspection before it can be released into stock. A received lot lands here with no
// on-hand and blocks production until inspected, so the queue is sorted oldest-first (most urgent).
const daysWaiting = (receivedAt?: string) =>
  receivedAt ? Math.floor((Date.now() - new Date(receivedAt).getTime()) / 86_400_000) : 0

function CategoryBadge({ category }: { category?: string }) {
  const label = category === 'grain' ? 'Grain' : category === 'additive' ? 'Intermediate' : 'Other'
  const tone = category === 'grain' ? 'bg-amber-100 text-amber-700' : 'bg-indigo-100 text-indigo-700'
  return <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${tone}`}>{label}</span>
}

function AgeBadge({ days }: { days: number }) {
  if (days <= 0) return <span className="text-[11px] px-2 py-0.5 rounded-full bg-gray-100 text-gray-500">today</span>
  const tone = days >= 1 ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
  return <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${tone}`}>{days}d waiting</span>
}

export default function GrainInspectionQueuePage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [lots, setLots] = useState<GrainLot[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = async () => {
    setErr(null)
    try {
      // No category filter → grain + intermediate + additive, everything quarantined.
      const { items } = await getLots('quarantined')
      items.sort((a, b) => new Date(a.receivedAt ?? 0).getTime() - new Date(b.receivedAt ?? 0).getTime())
      setLots(items)
    } catch { setErr("Couldn't load the inspection queue.") } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Incoming-Goods Inspection</h1>
        {lots.length > 0 && <span className="text-sm text-red-600 font-medium">{lots.length} awaiting</span>}
      </div>
      <p className="text-xs text-gray-500">
        Received lots stay quarantined — no on-hand, blocked from production — until you record the incoming-goods
        inspection and release them. Oldest first.
      </p>
      {err && <p className="text-xs text-red-600">{err}</p>}

      {loading ? (
        <p className="text-sm text-gray-400">Loading…</p>
      ) : lots.length === 0 ? (
        <div className="bg-white rounded-lg p-6 shadow-sm text-center">
          <p className="text-sm text-gray-500">Nothing awaiting inspection. 🎉</p>
          <p className="text-[11px] text-gray-400 mt-1">New lots appear here the moment a purchase order is received.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {lots.map(l => {
            const days = daysWaiting(l.receivedAt)
            return (
              <div key={l._id} className="bg-white rounded-lg p-3 shadow-sm">
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <p className="text-sm font-medium text-gray-900">{l.lotId} <span className="text-xs text-gray-400">{l.materialName}</span></p>
                    <p className="text-[11px] text-gray-400">
                      recv {Math.round(l.qtyReceived)}
                      {l.vendorName ? ` · ${l.vendorName}` : ''}
                      {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                      {l.receivedAt ? ` · ${l.receivedAt.slice(0, 10)}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <CategoryBadge category={l.category} />
                    <AgeBadge days={days} />
                  </div>
                </div>
                <LotInspection lot={l} orgId={orgId} onDone={load} />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
