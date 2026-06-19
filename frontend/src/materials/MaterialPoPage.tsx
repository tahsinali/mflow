import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { auth } from '../firebase'

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000'

interface PoLine {
  materialId: string
  qtyOrdered: number
  qtyReceived: number
}

interface Vendor {
  _id: string
  name: string
}

interface MaterialPo {
  _id: string
  poNumber: string
  vendorId: Vendor | null
  status: 'draft' | 'approved' | 'sent' | 'partially_received' | 'received'
  lines: PoLine[]
  createdAt: string
}

interface PoListResponse {
  pos: MaterialPo[]
}

interface MaterialItem {
  _id: string
  name: string
  unit: string
}

interface MaterialsResponse {
  items: MaterialItem[]
}

// Authed blob download — client.ts has no file download helper, so we
// replicate the same getIdToken() pattern directly.
async function downloadPdf(poId: string, poNumber: string) {
  const user = auth.currentUser
  if (!user) throw new Error('Not authenticated')
  const token = await user.getIdToken()
  const res = await fetch(`${BASE_URL}/api/materials/po/${poId}/pdf`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(await res.text())
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${poNumber}.pdf`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export default function MaterialPoPage() {
  const { user, logout } = useAuth()
  const [pos, setPos] = useState<MaterialPo[]>([])
  const [nameMap, setNameMap] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [genErr, setGenErr] = useState<string | null>(null)

  const [vendors, setVendors] = useState<{ _id: string; name: string }[]>([])
  const [adhoc, setAdhoc] = useState<{ vendorId: string; materialId: string; qty: string }>({ vendorId: '', materialId: '', qty: '' })
  const [adhocBusy, setAdhocBusy] = useState(false)
  const [adhocErr, setAdhocErr] = useState<string | null>(null)

  // Per-PO editable lines (draft state keyed by PO _id)
  const [draftLines, setDraftLines] = useState<Record<string, PoLine[]>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [saveErr, setSaveErr] = useState<Record<string, string>>({})
  const [approving, setApproving] = useState<string | null>(null)
  const [approveErr, setApproveErr] = useState<Record<string, string>>({})
  const [downloading, setDownloading] = useState<string | null>(null)
  const [downloadErr, setDownloadErr] = useState<Record<string, string>>({})

  // Per-PO receive qty inputs (keyed by poId, then line index)
  const [receiveQtys, setReceiveQtys] = useState<Record<string, Record<number, number>>>({})
  const [receiving, setReceiving] = useState<string | null>(null)
  const [receiveErr, setReceiveErr] = useState<Record<string, string>>({})

  const load = async () => {
    setErr(null)
    try {
      const [poRes, matRes, vendorRes] = await Promise.all([
        apiGet<PoListResponse>('/materials/po'),
        apiGet<MaterialsResponse>('/materials'),
        apiGet<{ vendors: { _id: string; name: string }[] }>('/materials/vendors'),
      ])
      const loaded = poRes.pos ?? []
      setPos(loaded)
      // Build id → name lookup for PO line display
      const map = new Map<string, string>()
      for (const m of matRes.items ?? []) {
        map.set(m._id, m.name)
      }
      setNameMap(map)
      setVendors(vendorRes.vendors ?? [])
      // Initialise editable draft lines from server state
      const init: Record<string, PoLine[]> = {}
      for (const po of loaded) {
        if (po.status === 'draft') {
          init[po._id] = (po.lines ?? []).map(l => ({ ...l }))
        }
      }
      setDraftLines(init)
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to load POs.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const generateDrafts = async () => {
    setGenErr(null)
    setGenerating(true)
    try {
      await apiPost('/materials/po/draft')
      await load()
    } catch (e: unknown) {
      setGenErr(e instanceof Error ? e.message : 'Failed to generate drafts.')
    } finally {
      setGenerating(false)
    }
  }

  const submitAdhoc = async (e: React.FormEvent) => {
    e.preventDefault()
    setAdhocErr(null)
    const qty = Number(adhoc.qty)
    if (!adhoc.vendorId || !adhoc.materialId || !(qty > 0)) { setAdhocErr('Pick vendor, item and qty > 0.'); return }
    setAdhocBusy(true)
    try {
      await apiPost('/materials/po/adhoc', { vendorId: adhoc.vendorId, lines: [{ materialId: adhoc.materialId, qtyOrdered: qty }] })
      setAdhoc({ vendorId: '', materialId: '', qty: '' })
      await load()
    } catch (e: unknown) { setAdhocErr(e instanceof Error ? e.message : 'Failed to create PO.') }
    finally { setAdhocBusy(false) }
  }

  const updateLineQty = (poId: string, idx: number, qty: number) => {
    setDraftLines(prev => ({
      ...prev,
      [poId]: (prev[poId] ?? []).map((l, i) => i === idx ? { ...l, qtyOrdered: qty } : l),
    }))
  }

  const saveLines = async (poId: string) => {
    setSaveErr(prev => ({ ...prev, [poId]: '' }))
    setSaving(poId)
    try {
      await apiPatch(`/materials/po/${poId}`, { lines: draftLines[poId] ?? [] })
      await load()
    } catch (e: unknown) {
      setSaveErr(prev => ({ ...prev, [poId]: e instanceof Error ? e.message : 'Failed to save.' }))
    } finally {
      setSaving(null)
    }
  }

  const approvePo = async (poId: string) => {
    setApproveErr(prev => ({ ...prev, [poId]: '' }))
    setApproving(poId)
    try {
      await apiPost(`/materials/po/${poId}/approve`)
      await load()
    } catch (e: unknown) {
      setApproveErr(prev => ({ ...prev, [poId]: e instanceof Error ? e.message : 'Failed to approve.' }))
    } finally {
      setApproving(null)
    }
  }

  const handleDownload = async (po: MaterialPo) => {
    setDownloadErr(prev => ({ ...prev, [po._id]: '' }))
    setDownloading(po._id)
    try {
      await downloadPdf(po._id, po.poNumber)
    } catch (e: unknown) {
      setDownloadErr(prev => ({ ...prev, [po._id]: e instanceof Error ? e.message : 'Download failed.' }))
    } finally {
      setDownloading(null)
    }
  }

  const updateReceiveQty = (poId: string, idx: number, qty: number) => {
    setReceiveQtys(prev => ({
      ...prev,
      [poId]: { ...(prev[poId] ?? {}), [idx]: qty },
    }))
  }

  const receivePo = async (poId: string, lines: PoLine[]) => {
    setReceiveErr(prev => ({ ...prev, [poId]: '' }))
    const qtys = receiveQtys[poId] ?? {}
    const received = lines
      .map((_, idx) => ({ index: idx, qty: qtys[idx] ?? 0 }))
      .filter(l => l.qty > 0)
    if (received.length === 0) {
      setReceiveErr(prev => ({ ...prev, [poId]: 'Enter at least one received qty.' }))
      return
    }
    setReceiving(poId)
    try {
      await apiPost(`/materials/po/${poId}/receive`, { received })
      // Clear inputs for this PO then reload
      setReceiveQtys(prev => { const next = { ...prev }; delete next[poId]; return next })
      await load()
    } catch (e: unknown) {
      setReceiveErr(prev => ({ ...prev, [poId]: e instanceof Error ? e.message : 'Failed to receive.' }))
    } finally {
      setReceiving(null)
    }
  }

  const statusPill = (status: MaterialPo['status']) => {
    if (status === 'draft') return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">draft</span>
    if (status === 'approved') return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">approved</span>
    if (status === 'sent') return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-green-100 text-green-700">sent</span>
    if (status === 'partially_received') return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-orange-100 text-orange-700">partial</span>
    return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-teal-100 text-teal-700">received</span>
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading POs…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-start">
        <h1 className="font-semibold text-gray-900">Material Purchase Orders</h1>
        <button onClick={logout} className="text-sm text-gray-500">Sign out</button>
      </div>
      <div className="flex flex-wrap gap-3">
        <a href="/admin" className="text-sm text-blue-600">← System Admin</a>
        <a href="/materials" className="text-sm text-blue-600">→ Packing Materials</a>
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      {/* Generate drafts */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-sm font-medium text-gray-700">Generate draft POs from low-stock materials</p>
        <p className="text-xs text-gray-400">Creates one PO per vendor for materials below par level that have a preferred vendor.</p>
        {genErr && <p className="text-xs text-red-600">{genErr}</p>}
        <button
          onClick={generateDrafts}
          disabled={generating}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40"
        >
          {generating ? 'Generating…' : 'Generate drafts from low stock'}
        </button>
      </div>

      {/* Ad-hoc single-item PO */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-sm font-medium text-gray-700">Raise a PO for one item</p>
        <form onSubmit={submitAdhoc} className="space-y-2">
          <select value={adhoc.vendorId} onChange={e => setAdhoc(a => ({ ...a, vendorId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">— vendor —</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select>
          <select value={adhoc.materialId} onChange={e => setAdhoc(a => ({ ...a, materialId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">— item —</option>
            {[...nameMap.entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <div className="flex gap-2">
            <input type="number" min={1} placeholder="Qty" value={adhoc.qty}
              onChange={e => setAdhoc(a => ({ ...a, qty: e.target.value }))}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums" />
            <button type="submit" disabled={adhocBusy}
              className="flex-1 bg-gray-900 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
              {adhocBusy ? 'Creating…' : 'Create draft PO'}
            </button>
          </div>
          {adhocErr && <p className="text-xs text-red-600">{adhocErr}</p>}
        </form>
      </div>

      {/* PO list */}
      {(pos ?? []).length === 0 && (
        <p className="text-sm text-gray-400">No purchase orders yet. Generate drafts from low stock above.</p>
      )}

      {(pos ?? []).map(po => (
        <div key={po._id} className="bg-white rounded-lg p-4 shadow-sm space-y-3">
          {/* Header row */}
          <div className="flex justify-between items-start">
            <div>
              <p className="text-sm font-semibold text-gray-900">{po.poNumber}</p>
              <p className="text-xs text-gray-500">
                {po.vendorId?.name ?? '—'} · {new Date(po.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {statusPill(po.status)}
            </div>
          </div>

          {/* Lines */}
          {(po.lines ?? []).length > 0 && (
            <div className="border border-gray-100 rounded-lg overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-100">
                    <th className="text-left px-3 py-2 text-xs font-medium text-gray-500">Material</th>
                    <th className="text-right px-3 py-2 text-xs font-medium text-gray-500">Ordered</th>
                    <th className="text-right px-3 py-2 text-xs font-medium text-gray-500">Received</th>
                  </tr>
                </thead>
                <tbody>
                  {(po.status === 'draft' ? (draftLines[po._id] ?? po.lines) : (po.lines ?? [])).map((line, idx) => (
                    <tr key={idx} className="border-t border-gray-50">
                      <td className="px-3 py-2 text-gray-700 text-xs">{nameMap.get(line.materialId) ?? line.materialId}</td>
                      <td className="px-3 py-2 text-right">
                        {po.status === 'draft' ? (
                          <input
                            type="number"
                            min={0}
                            value={(draftLines[po._id]?.[idx]?.qtyOrdered) ?? line.qtyOrdered}
                            onChange={e => updateLineQty(po._id, idx, Number(e.target.value))}
                            className="w-20 border border-gray-200 rounded px-2 py-0.5 text-sm text-right tabular-nums"
                          />
                        ) : (
                          <span className="tabular-nums text-gray-900">{line.qtyOrdered}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500">{line.qtyReceived}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(po.lines ?? []).length === 0 && (
            <p className="text-xs text-gray-400">No lines on this PO.</p>
          )}

          {/* Draft actions: save + approve */}
          {po.status === 'draft' && (
            <div className="space-y-2">
              {saveErr[po._id] && <p className="text-xs text-red-600">{saveErr[po._id]}</p>}
              <button
                onClick={() => saveLines(po._id)}
                disabled={saving === po._id}
                className="w-full border border-gray-200 text-gray-700 rounded-lg py-2 text-sm font-medium disabled:opacity-40"
              >
                {saving === po._id ? 'Saving…' : 'Save quantities'}
              </button>

              {['plant_manager', 'inventory_manager'].some(r => user?.roles.includes(r as any)) && (
                <>
                  {approveErr[po._id] && <p className="text-xs text-red-600">{approveErr[po._id]}</p>}
                  <button
                    onClick={() => approvePo(po._id)}
                    disabled={approving === po._id}
                    className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
                  >
                    {approving === po._id ? 'Approving…' : 'Approve'}
                  </button>
                </>
              )}
            </div>
          )}

          {/* Approved / sent: download PDF */}
          {(po.status === 'approved' || po.status === 'sent') && (
            <div className="space-y-1">
              {downloadErr[po._id] && <p className="text-xs text-red-600">{downloadErr[po._id]}</p>}
              <button
                onClick={() => handleDownload(po)}
                disabled={downloading === po._id}
                className="w-full border border-blue-200 text-blue-600 rounded-lg py-2 text-sm font-medium disabled:opacity-40"
              >
                {downloading === po._id ? 'Downloading…' : 'Download PDF'}
              </button>
            </div>
          )}

          {/* Receive panel — shown for approved, sent, partially_received */}
          {(po.status === 'approved' || po.status === 'sent' || po.status === 'partially_received') && (
            <div className="border border-gray-100 rounded-lg p-3 space-y-3">
              <p className="text-xs font-semibold text-gray-600 uppercase tracking-wide">Record receipt</p>
              <div className="space-y-2">
                {(po.lines ?? []).map((line, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <span className="flex-1 text-xs text-gray-700 truncate">
                      {nameMap.get(line.materialId) ?? line.materialId}
                    </span>
                    <span className="text-xs text-gray-400 tabular-nums whitespace-nowrap">
                      {line.qtyReceived}/{line.qtyOrdered}
                    </span>
                    <input
                      type="number"
                      min={0}
                      placeholder="0"
                      value={receiveQtys[po._id]?.[idx] ?? ''}
                      onChange={e => updateReceiveQty(po._id, idx, Number(e.target.value))}
                      className="w-20 border border-gray-200 rounded px-2 py-0.5 text-sm text-right tabular-nums"
                    />
                  </div>
                ))}
              </div>
              {receiveErr[po._id] && <p className="text-xs text-red-600">{receiveErr[po._id]}</p>}
              <button
                onClick={() => receivePo(po._id, po.lines ?? [])}
                disabled={receiving === po._id}
                className="w-full bg-teal-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
              >
                {receiving === po._id ? 'Recording…' : 'Record receipt'}
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
