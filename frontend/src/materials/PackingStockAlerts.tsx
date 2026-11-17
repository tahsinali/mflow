import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { packCatLabel } from '../lib/packingCategory'

// The two notices the retired Packing Materials stock page carried above its list (moved onto Stock Levels & Config,
// Tahsin 2026-11-17): materials projected short for the coming plan, and coded labels left over from a batch awaiting a
// reuse-or-discard decision. Both endpoints are manager-only and fail silently for anyone else.
interface ProjectedShortfall { materialId: string; demand: number; shortfall: number }
interface AlertsResponse { horizonDays: number; projected: ProjectedShortfall[] }
interface LeftoverItem { flagId: string; jobId: string | null; batchCode: string | null; delta: number; materials: { materialId: string; name: string; qtyPerUnit: number }[] }

export default function PackingStockAlerts({ materials, onChanged }: {
  materials: { _id: string; name: string; category?: string }[]; onChanged: () => void
}) {
  const [alerts, setAlerts] = useState<AlertsResponse | null>(null)
  const [leftovers, setLeftovers] = useState<LeftoverItem[]>([])
  const [resolving, setResolving] = useState<string | null>(null)

  const loadLeftovers = async () => {
    try { setLeftovers((await apiGet<{ items: LeftoverItem[] }>('/materials/leftovers')).items) } catch { /* 403 for non-managers */ }
  }
  useEffect(() => {
    apiGet<AlertsResponse>('/materials/alerts').then(setAlerts).catch(() => { /* 403 for non-managers */ })
    void loadLeftovers()
  }, [])

  const resolve = async (flagId: string, decision: 'reuse' | 'discard') => {
    setResolving(flagId)
    try { await apiPost(`/materials/leftover/${flagId}/resolve`, { decision }); await loadLeftovers(); onChanged() }
    catch { /* ignore */ } finally { setResolving(null) }
  }

  const labelById = new Map(materials.map(m => [m._id, `${m.name}${m.category ? ` — ${packCatLabel(m.category)}` : ''}`]))
  return (
    <>
      {alerts && alerts.projected.length > 0 && (
        <div className="rounded-lg border border-warn bg-warn-soft px-4 py-3 space-y-1 max-w-2xl">
          <p className="text-sm font-semibold text-warn">
            ⚠️ {alerts.projected.length} material{alerts.projected.length !== 1 ? 's' : ''} projected short for the next {alerts.horizonDays} days' plan
          </p>
          <ul className="list-disc list-inside space-y-0.5">
            {alerts.projected.map(p => <li key={p.materialId} className="text-sm text-warn">{labelById.get(p.materialId) ?? p.materialId}</li>)}
          </ul>
        </div>
      )}
      {leftovers.map(l => (
        <div key={l.flagId} className="rounded-lg border border-accent bg-accent-soft px-4 py-3 space-y-2 max-w-2xl">
          <p className="text-sm font-semibold text-accent">
            {l.delta} coded article{l.delta !== 1 ? 's' : ''} left over{l.batchCode ? ` · batch ${l.batchCode}` : ''}
          </p>
          <p className="text-xs text-accent">{l.materials.map(m => m.name).join(', ')}</p>
          <div className="flex gap-2">
            <button onClick={() => resolve(l.flagId, 'reuse')} disabled={resolving === l.flagId}
              className="flex-1 text-xs bg-good text-white rounded-lg py-2 font-medium disabled:opacity-40">Reuse (credit stock)</button>
            <button onClick={() => resolve(l.flagId, 'discard')} disabled={resolving === l.flagId}
              className="flex-1 text-xs border border-bad text-bad rounded-lg py-2 font-medium disabled:opacity-40">Discard</button>
          </div>
        </div>
      ))}
    </>
  )
}
