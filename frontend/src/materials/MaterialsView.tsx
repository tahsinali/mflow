import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { useAuth } from '../auth/AuthContext'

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
  const [alerts, setAlerts] = useState<AlertsResponse | null>(null)

  // Stock-in / write-off form state
  const [stockInForm, setStockInForm] = useState<AdjustForm>(EMPTY_FORM)
  const [writeOffForm, setWriteOffForm] = useState<AdjustForm>(EMPTY_FORM)
  const [stockInBusy, setStockInBusy] = useState(false)
  const [writeOffBusy, setWriteOffBusy] = useState(false)
  const [stockInErr, setStockInErr] = useState<string | null>(null)
  const [writeOffErr, setWriteOffErr] = useState<string | null>(null)
  const [adjForm, setAdjForm] = useState({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [adjBusy, setAdjBusy] = useState(false)
  const [adjErr, setAdjErr] = useState<string | null>(null)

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

  const submitStockIn = async (e: React.FormEvent) => {
    e.preventDefault()
    setStockInErr(null)
    const qty = Number(stockInForm.qty)
    if (!stockInForm.materialId || !(qty > 0)) {
      setStockInErr('Select a material and enter qty > 0.')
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

  const submitWriteOff = async (e: React.FormEvent) => {
    e.preventDefault()
    setWriteOffErr(null)
    const qty = Number(writeOffForm.qty)
    if (!writeOffForm.materialId || !(qty > 0)) {
      setWriteOffErr('Select a material and enter qty > 0.')
      return
    }
    setWriteOffBusy(true)
    try {
      await apiPost('/materials/write-off', {
        materialId: writeOffForm.materialId,
        qty,
        note: writeOffForm.note || undefined,
      })
      setWriteOffForm(EMPTY_FORM)
      await load()
    } catch (e: unknown) {
      setWriteOffErr(e instanceof Error ? e.message : 'Write-off failed.')
    } finally {
      setWriteOffBusy(false)
    }
  }

  const submitAdjust = async (e: React.FormEvent) => {
    e.preventDefault()
    setAdjErr(null)
    const delta = Number(adjForm.delta)
    if (!adjForm.materialId || !Number.isFinite(delta) || delta === 0) {
      setAdjErr('Select a material and a non-zero ± qty.')
      return
    }
    setAdjBusy(true)
    try {
      await apiPost(`/materials/${adjForm.materialId}/adjust`, { delta, reason: adjForm.reason })
      setAdjForm({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key })
      await load()
    } catch (e: unknown) {
      setAdjErr(e instanceof Error ? e.message : 'Adjustment failed.')
    } finally {
      setAdjBusy(false)
    }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading materials…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Packing Materials</h1>
        {isInv && (
          <div className="flex gap-3">
            <a href="/materials/invoices" className="text-sm text-blue-600">+ Invoice PDF</a>
            <a href="/materials/config" className="text-sm text-blue-600">+ Config</a>
          </div>
        )}
      </div>
      <a href={isInv ? '/admin' : '/tasks'} className="text-sm text-blue-600">← Back</a>

      {alerts && alerts.projected.length > 0 && (() => {
        const nameById = new Map(items.map(m => [m._id, m.name]))
        return (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 space-y-1">
            <p className="text-sm font-semibold text-amber-800">
              ⚠️ {alerts.projected.length} material{alerts.projected.length !== 1 ? 's' : ''} projected short for the next {alerts.horizonDays} days' plan
            </p>
            <ul className="list-disc list-inside space-y-0.5">
              {alerts.projected.map(p => (
                <li key={p.materialId} className="text-sm text-amber-700">
                  {nameById.get(p.materialId) ?? p.materialId}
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
                  <td className="px-4 py-3 text-right tabular-nums text-gray-900">{m.onHand}</td>
                  <td className="px-4 py-3 text-gray-500">{m.unit}</td>
                  <td className="px-4 py-3">
                    <StatusPill status={m.status} />
                  </td>
                  <td className="px-4 py-3">
                    {m.tracking === 'manual' && (
                      <button
                        disabled={flagging === m._id}
                        onClick={() => flagLow(m._id)}
                        className="text-xs text-amber-600 border border-amber-200 rounded px-2 py-0.5 disabled:opacity-40"
                      >
                        Flag low
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Stock-in form */}
      {isInv && (
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-sm font-semibold text-gray-700">Stock in</p>
        <form onSubmit={submitStockIn} className="space-y-2">
          <select
            value={stockInForm.materialId}
            onChange={e => setStockInForm(f => ({ ...f, materialId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white"
          >
            <option value="">— select material —</option>
            {items.map(m => (
              <option key={m._id} value={m._id}>{m.name}{m.size ? ` ${m.size}` : ''}</option>
            ))}
          </select>
          <div className="flex gap-2">
            <input
              type="number"
              min={1}
              placeholder="Qty"
              value={stockInForm.qty}
              onChange={e => setStockInForm(f => ({ ...f, qty: e.target.value }))}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums"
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
            {stockInBusy ? 'Saving…' : 'Stock in'}
          </button>
        </form>
      </div>
      )}

      {/* Write-off form */}
      {isInv && (
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-sm font-semibold text-gray-700">Write off</p>
        <form onSubmit={submitWriteOff} className="space-y-2">
          <select
            value={writeOffForm.materialId}
            onChange={e => setWriteOffForm(f => ({ ...f, materialId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white"
          >
            <option value="">— select material —</option>
            {items.map(m => (
              <option key={m._id} value={m._id}>{m.name}{m.size ? ` ${m.size}` : ''}</option>
            ))}
          </select>
          <div className="flex gap-2">
            <input
              type="number"
              min={1}
              placeholder="Qty"
              value={writeOffForm.qty}
              onChange={e => setWriteOffForm(f => ({ ...f, qty: e.target.value }))}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums"
            />
            <input
              type="text"
              placeholder="Note (optional)"
              value={writeOffForm.note}
              onChange={e => setWriteOffForm(f => ({ ...f, note: e.target.value }))}
              className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </div>
          {writeOffErr && <p className="text-xs text-red-600">{writeOffErr}</p>}
          <button
            type="submit"
            disabled={writeOffBusy}
            className="w-full bg-red-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
          >
            {writeOffBusy ? 'Saving…' : 'Write off'}
          </button>
        </form>
      </div>
      )}

      {/* Adjust form (signed delta, 5 unified reasons) */}
      {isInv && (
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-sm font-semibold text-gray-700">Adjust stock</p>
        <form onSubmit={submitAdjust} className="space-y-2">
          <select
            value={adjForm.materialId}
            onChange={e => setAdjForm(f => ({ ...f, materialId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white"
          >
            <option value="">— select material —</option>
            {items.map(m => (
              <option key={m._id} value={m._id}>{m.name}{m.size ? ` ${m.size}` : ''}</option>
            ))}
          </select>
          <div className="flex gap-2">
            <input
              type="number"
              placeholder="± qty"
              value={adjForm.delta}
              onChange={e => setAdjForm(f => ({ ...f, delta: e.target.value }))}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums"
            />
            <select
              value={adjForm.reason}
              onChange={e => setAdjForm(f => ({ ...f, reason: e.target.value }))}
              className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white"
            >
              {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </div>
          {adjErr && <p className="text-xs text-red-600">{adjErr}</p>}
          <button
            type="submit"
            disabled={adjBusy}
            className="w-full bg-gray-900 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
          >
            {adjBusy ? 'Saving…' : 'Record adjustment'}
          </button>
        </form>
      </div>
      )}
    </div>
  )
}
