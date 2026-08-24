import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import { packCatLabel } from '../lib/packingCategory'
import { ReconcilePanel } from '../stock/ReconcilePanel'
import type { ReconcileItem } from '../stock/reconcile'

interface Material {
  _id: string
  category: string
  name: string
  size?: string
  productSku?: string
  tracking: 'derived' | 'manual'
  unit: string
  onHand: number
  status: 'ok' | 'amber' | 'red' | 'out'
  parLevel: number
  amberThreshold: number
  redThreshold: number
  orderMultiple: number
  preferredVendorId?: string
}

interface MaterialsResponse {
  items: Material[]
}

interface ProjectedShortfall {
  materialId: string
  demand: number
  shortfall: number
}

interface AlertsResponse {
  horizonDays: number
  reactive: unknown[]
  projected: ProjectedShortfall[]
}

function StatusPill({ status }: { status: Material['status'] }) {
  if (status === 'ok') return (
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-surface-alt text-ink-soft">ok</span>
  )
  if (status === 'amber') return (
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-warn-soft text-warn">amber</span>
  )
  if (status === 'red') return (
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-bad-soft text-bad">red</span>
  )
  // out
  return (
    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-bad-soft text-bad">out</span>
  )
}

export default function MaterialsView() {
  const { user } = useAuth()
  const isInv = !!user?.roles.includes('inventory_manager') || !!user?.roles.includes('plant_manager')
  // Reconcile is gated wider on the backend (plant_manager/inventory_manager/supervisor, uniform across
  // categories) than isInv above, which also guards unrelated config/leftovers capabilities on this page.
  const canReconcile = isInv || !!user?.roles.includes('supervisor')

  const [items, setItems] = useState<Material[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [flagging, setFlagging] = useState<string | null>(null)
  const [alerts, setAlerts] = useState<AlertsResponse | null>(null)

  const load = async () => {
    try {
      const res = await apiGet<MaterialsResponse>('/materials')
      setItems(res.items)
    } catch (e) {
      setErr('Failed to load materials.')
    } finally {
      setLoading(false)
    }
  }

  const loadAlerts = async () => {
    try {
      const res = await apiGet<AlertsResponse>('/materials/alerts')
      setAlerts(res)
    } catch {
      // Non-INV roles will 403; any failure is silent — per-row pills cover reactive stock.
    }
  }

  interface LeftoverItem { flagId: string; jobId: string | null; batchCode: string | null; delta: number; materials: { materialId: string; name: string; qtyPerUnit: number }[] }
  const [leftovers, setLeftovers] = useState<LeftoverItem[]>([])
  const [resolving, setResolving] = useState<string | null>(null)
  const loadLeftovers = async () => {
    try { const r = await apiGet<{ items: LeftoverItem[] }>('/materials/leftovers'); setLeftovers(r.items) }
    catch { /* non-INV roles 403 silently */ }
  }
  const resolveLeftover = async (flagId: string, decision: 'reuse' | 'discard') => {
    setResolving(flagId)
    try { await apiPost(`/materials/leftover/${flagId}/resolve`, { decision }); await Promise.all([loadLeftovers(), load()]) }
    catch { /* ignore */ } finally { setResolving(null) }
  }

  useEffect(() => {
    load()
    loadAlerts()
    loadLeftovers()
  }, [])

  const flagLow = async (id: string) => {
    // Task 9 wires this endpoint — placeholder for now
    setFlagging(id)
    try {
      await apiPost(`/materials/${id}/flag-low`)
      await load()
    } catch {
      // no-op until Task 9
    } finally {
      setFlagging(null)
    }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading materials…</div>

  const exportCsv = () => {
    const csv = toCsv(items, [
      { header: 'Category', value: m => m.category },
      { header: 'Name', value: m => m.name },
      { header: 'Size', value: m => m.size ?? '' },
      { header: 'Product SKU', value: m => m.productSku ?? '' },
      { header: 'Unit', value: m => m.unit },
      { header: 'On-hand', value: m => m.onHand },
      { header: 'Status', value: m => m.status },
    ])
    downloadCsv(`packing-materials-stock-${csvStamp()}.csv`, csv)
  }

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Packing Materials</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportCsv} disabled={items.length === 0} />
          {isInv && <a href="/materials/config" className="text-sm text-accent">+ Config</a>}
        </div>
      </div>
      <a href={isInv ? '/admin' : '/tasks'} className="text-sm text-accent">← Back</a>

      {alerts && alerts.projected.length > 0 && (() => {
        // Label = name + its packing type (front label / back label / pouch …), so same-named labels
        // and pouches are distinguishable in the alert.
        const labelById = new Map(items.map(m => [m._id, `${m.name}${m.category ? ` — ${packCatLabel(m.category)}` : ''}`]))
        return (
          <div className="rounded-lg border border-warn bg-warn-soft px-4 py-3 space-y-1">
            <p className="text-sm font-semibold text-warn">
              ⚠️ {alerts.projected.length} material{alerts.projected.length !== 1 ? 's' : ''} projected short for the next {alerts.horizonDays} days' plan
            </p>
            <ul className="list-disc list-inside space-y-0.5">
              {alerts.projected.map(p => (
                <li key={p.materialId} className="text-sm text-warn">
                  {labelById.get(p.materialId) ?? p.materialId}
                </li>
              ))}
            </ul>
          </div>
        )
      })()}

      {isInv && leftovers.length > 0 && (
        <div className="space-y-2">
          {leftovers.map(l => (
            <div key={l.flagId} className="rounded-lg border border-accent bg-accent-soft px-4 py-3 space-y-2">
              <p className="text-sm font-semibold text-accent">
                {l.delta} coded article{l.delta !== 1 ? 's' : ''} left over
                {l.batchCode ? ` · batch ${l.batchCode}` : ''}
              </p>
              <p className="text-xs text-accent">{l.materials.map(m => m.name).join(', ')}</p>
              <div className="flex gap-2">
                <button onClick={() => resolveLeftover(l.flagId, 'reuse')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs bg-good text-white rounded-lg py-2 font-medium disabled:opacity-40">
                  Reuse (credit stock)
                </button>
                <button onClick={() => resolveLeftover(l.flagId, 'discard')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs border border-bad text-bad rounded-lg py-2 font-medium disabled:opacity-40">
                  Discard
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {err && <p className="text-sm text-bad">{err}</p>}

      {items.length === 0 && !err && (
        <p className="text-sm text-ink-faint">No materials configured yet.</p>
      )}

      {items.length > 0 && (
        <div className="bg-surface rounded-lg shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line-soft">
                <th className="text-left px-4 py-2.5 text-xs font-medium text-ink-soft">Name</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-ink-soft">Category</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium text-ink-soft">On hand</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-ink-soft">Unit</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-ink-soft">Status</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m._id} className="border-t border-line-soft">
                  <td className="px-4 py-3 font-medium text-ink">
                    {m.name}
                    {m.size && <span className="ml-1 text-xs text-ink-faint">{m.size}</span>}
                  </td>
                  <td className="px-4 py-3 text-ink-soft capitalize">{m.category}</td>
                  <td className={`px-4 py-3 text-right tabular-nums ${m.onHand < 0 ? 'text-bad font-semibold' : 'text-ink'}`}>{m.onHand}</td>
                  <td className="px-4 py-3 text-ink-soft">{m.unit}</td>
                  <td className="px-4 py-3">
                    <StatusPill status={m.status} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-2 whitespace-nowrap">
                      {m.tracking === 'manual' && (
                        <button
                          disabled={flagging === m._id}
                          onClick={() => flagLow(m._id)}
                          className="text-xs text-warn border border-warn rounded px-2 py-0.5 disabled:opacity-40"
                        >
                          Flag low
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canReconcile && (
        <ReconcilePanel category="packing" title="Reconcile packing materials to physical count"
          items={items.map((m): ReconcileItem => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'pcs', bookOnHand: m.onHand }))}
          onDone={load} />
      )}
    </div>
  )
}
