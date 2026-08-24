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
  const tone = category === 'grain' ? 'bg-warn-soft text-warn' : 'bg-accent-soft text-accent'
  return <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${tone}`}>{label}</span>
}

function AgeBadge({ days }: { days: number }) {
  if (days <= 0) return <span className="text-[11px] px-2 py-0.5 rounded-full bg-surface-alt text-ink-soft">today</span>
  const tone = days >= 1 ? 'bg-bad-soft text-bad' : 'bg-warn-soft text-warn'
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
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Incoming-Goods Inspection</h1>
        {lots.length > 0 && <span className="text-sm text-bad font-medium">{lots.length} awaiting</span>}
      </div>
      <p className="text-xs text-ink-soft">
        Received lots stay quarantined — no on-hand, blocked from production — until you record the incoming-goods
        inspection and release them. Oldest first.
      </p>
      {err && <p className="text-xs text-bad">{err}</p>}

      {loading ? (
        <p className="text-sm text-ink-faint">Loading…</p>
      ) : lots.length === 0 ? (
        <div className="bg-surface rounded-lg p-6 shadow-sm text-center">
          <p className="text-sm text-ink-soft">Nothing awaiting inspection. 🎉</p>
          <p className="text-[11px] text-ink-faint mt-1">New lots appear here the moment a purchase order is received.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {lots.map(l => {
            const days = daysWaiting(l.receivedAt)
            return (
              <div key={l._id} className="bg-surface rounded-lg p-3 shadow-sm">
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <p className="text-sm font-medium text-ink">{l.lotId} <span className="text-xs text-ink-faint">{l.materialName}</span></p>
                    <p className="text-[11px] text-ink-faint">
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
