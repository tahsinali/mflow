import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { MaterialCombobox } from './MaterialCombobox'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import { packCatLabel } from '../lib/packingCategory'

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
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">ok</span>
  )
  if (status === 'amber') return (
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">amber</span>
  )
  if (status === 'red') return (
    <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-red-100 text-red-700">red</span>
  )
  // out
  return (
    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700">out</span>
  )
}

interface AdjustForm {
  materialId: string
  qty: string
  note: string
}

const EMPTY_FORM: AdjustForm = { materialId: '', qty: '', note: '' }

export default function MaterialsView() {
  const { user } = useAuth()
  const isInv = !!user?.roles.includes('inventory_manager') || !!user?.roles.includes('plant_manager')

  const [items, setItems] = useState<Material[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [flagging, setFlagging] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [alerts, setAlerts] = useState<AlertsResponse | null>(null)

  // Update-stock (stock-in) form state
  const [stockInForm, setStockInForm] = useState<AdjustForm>(EMPTY_FORM)
  const [stockInBusy, setStockInBusy] = useState(false)
  const [stockInErr, setStockInErr] = useState<string | null>(null)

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

  // Delete from the catalog: the backend hard-deletes when unused, else deactivates (keeps history).
  const deleteMaterial = async (id: string, name: string) => {
    if (!window.confirm(`Delete "${name}"? If it has any stock, BOM or PO history it will be deactivated (hidden but kept for records) instead of removed.`)) return
    setDeleting(id)
    try {
      const res = await apiDelete<{ deleted: boolean }>(`/materials/${id}`)
      await load()
      window.alert(res.deleted
        ? `"${name}" deleted.`
        : `"${name}" had history, so it was deactivated — removed from this list, records preserved.`)
    } catch (e: unknown) {
      window.alert(e instanceof Error ? e.message : 'Delete failed.')
    } finally {
      setDeleting(null)
    }
  }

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

  const submitStockIn = async (e: React.FormEvent) => {
    e.preventDefault()
    setStockInErr(null)
    const qty = Number(stockInForm.qty)
    if (!stockInForm.materialId || !Number.isFinite(qty) || qty === 0) {
      setStockInErr('Select a material and enter a non-zero qty (use a negative to reduce stock).')
      return
    }
    setStockInBusy(true)
    try {
      await apiPost('/materials/stock-in', {
        materialId: stockInForm.materialId,
        qty,
        note: stockInForm.note || undefined,
      })
      setStockInForm(EMPTY_FORM)
      await load()
    } catch (e: unknown) {
      setStockInErr(e instanceof Error ? e.message : 'Stock-in failed.')
    } finally {
      setStockInBusy(false)
    }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading materials…</div>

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
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Packing Materials</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportCsv} disabled={items.length === 0} />
          {isInv && <a href="/materials/config" className="text-sm text-blue-600">+ Config</a>}
        </div>
      </div>
      <a href={isInv ? '/admin' : '/tasks'} className="text-sm text-blue-600">← Back</a>

      {alerts && alerts.projected.length > 0 && (() => {
        // Label = name + its packing type (front label / back label / pouch …), so same-named labels
        // and pouches are distinguishable in the alert.
        const labelById = new Map(items.map(m => [m._id, `${m.name}${m.category ? ` — ${packCatLabel(m.category)}` : ''}`]))
        return (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 space-y-1">
            <p className="text-sm font-semibold text-amber-800">
              ⚠️ {alerts.projected.length} material{alerts.projected.length !== 1 ? 's' : ''} projected short for the next {alerts.horizonDays} days' plan
            </p>
            <ul className="list-disc list-inside space-y-0.5">
              {alerts.projected.map(p => (
                <li key={p.materialId} className="text-sm text-amber-700">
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
            <div key={l.flagId} className="rounded-lg border border-purple-300 bg-purple-50 px-4 py-3 space-y-2">
              <p className="text-sm font-semibold text-purple-800">
                {l.delta} coded article{l.delta !== 1 ? 's' : ''} left over
                {l.batchCode ? ` · batch ${l.batchCode}` : ''}
              </p>
              <p className="text-xs text-purple-700">{l.materials.map(m => m.name).join(', ')}</p>
              <div className="flex gap-2">
                <button onClick={() => resolveLeftover(l.flagId, 'reuse')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs bg-green-600 text-white rounded-lg py-2 font-medium disabled:opacity-40">
                  Reuse (credit stock)
                </button>
                <button onClick={() => resolveLeftover(l.flagId, 'discard')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs border border-red-300 text-red-700 rounded-lg py-2 font-medium disabled:opacity-40">
                  Discard
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {err && <p className="text-sm text-red-600">{err}</p>}

      {items.length === 0 && !err && (
        <p className="text-sm text-gray-400">No materials configured yet.</p>
      )}

      {items.length > 0 && (
        <div className="bg-white rounded-lg shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100">
                <th className="text-left px-4 py-2.5 text-xs font-medium text-gray-500">Name</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-gray-500">Category</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium text-gray-500">On hand</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-gray-500">Unit</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-gray-500">Status</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m._id} className="border-t border-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">
                    {m.name}
                    {m.size && <span className="ml-1 text-xs text-gray-400">{m.size}</span>}
                  </td>
                  <td className="px-4 py-3 text-gray-600 capitalize">{m.category}</td>
                  <td className={`px-4 py-3 text-right tabular-nums ${m.onHand < 0 ? 'text-red-600 font-semibold' : 'text-gray-900'}`}>{m.onHand}</td>
                  <td className="px-4 py-3 text-gray-500">{m.unit}</td>
                  <td className="px-4 py-3">
                    <StatusPill status={m.status} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-2 whitespace-nowrap">
                      {m.tracking === 'manual' && (
                        <button
                          disabled={flagging === m._id}
                          onClick={() => flagLow(m._id)}
                          className="text-xs text-amber-600 border border-amber-200 rounded px-2 py-0.5 disabled:opacity-40"
                        >
                          Flag low
                        </button>
                      )}
                      {isInv && (
                        <button
                          disabled={deleting === m._id}
                          onClick={() => deleteMaterial(m._id, m.name)}
                          className="text-xs text-red-600 disabled:opacity-40"
                        >
                          {deleting === m._id ? '…' : 'Delete'}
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

      {/* Update stock (stock-in) form */}
      {isInv && (
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-sm font-semibold text-gray-700">Update stock</p>
        <form onSubmit={submitStockIn} className="space-y-2">
          <MaterialCombobox
            items={items}
            value={stockInForm.materialId}
            onChange={id => setStockInForm(f => ({ ...f, materialId: id }))}
          />
          <div className="flex gap-2">
            <input
              type="number"
              step="any"
              placeholder="Qty (− to reduce)"
              value={stockInForm.qty}
              onChange={e => setStockInForm(f => ({ ...f, qty: e.target.value }))}
              className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums"
            />
            <input
              type="text"
              placeholder="Note (optional)"
              value={stockInForm.note}
              onChange={e => setStockInForm(f => ({ ...f, note: e.target.value }))}
              className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </div>
          {stockInErr && <p className="text-xs text-red-600">{stockInErr}</p>}
          <button
            type="submit"
            disabled={stockInBusy}
            className="w-full bg-teal-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
          >
            {stockInBusy ? 'Saving…' : 'Update stock'}
          </button>
        </form>
      </div>
      )}
    </div>
  )
}
