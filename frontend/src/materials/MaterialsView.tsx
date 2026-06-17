import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

interface Material {
  _id: string
  category: string
  name: string
  size?: string
  productSku?: string
  tracking: 'auto' | 'manual'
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

export default function MaterialsView() {
  const [items, setItems] = useState<Material[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [flagging, setFlagging] = useState<string | null>(null)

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

  useEffect(() => { load() }, [])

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

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading materials…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Packing Materials</h1>
        <a href="/materials/config" className="text-sm text-blue-600">+ Config</a>
      </div>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>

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
    </div>
  )
}
