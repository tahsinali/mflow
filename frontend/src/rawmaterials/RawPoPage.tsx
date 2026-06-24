import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { auth } from '../firebase'

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000'

interface PoLine { materialId: string; qtyOrdered: number; qtyReceived: number }
interface Vendor { _id: string; name: string }
interface RawPo {
  _id: string; poNumber: string; vendorId: Vendor | null
  status: 'draft' | 'approved' | 'sent' | 'partially_received' | 'received'
  lines: PoLine[]; createdAt: string
}

async function downloadPdf(poId: string, poNumber: string) {
  const user = auth.currentUser
  if (!user) throw new Error('Not authenticated')
  const token = await user.getIdToken()
  const res = await fetch(`${BASE_URL}/api/raw-materials/po/${poId}/pdf`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(await res.text())
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = `${poNumber}.pdf`
  document.body.appendChild(a); a.click(); a.remove()
  URL.revokeObjectURL(url)
}

export default function RawPoPage() {
  const { user } = useAuth()
  const [pos, setPos] = useState<RawPo[]>([])
  const [nameMap, setNameMap] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [genErr, setGenErr] = useState<string | null>(null)
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [adhoc, setAdhoc] = useState({ vendorId: '', materialId: '', qty: '' })
  const [adhocBusy, setAdhocBusy] = useState(false)
  const [adhocErr, setAdhocErr] = useState<string | null>(null)
  const [draftLines, setDraftLines] = useState<Record<string, PoLine[]>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [approving, setApproving] = useState<string | null>(null)
  const [rowErr, setRowErr] = useState<Record<string, string>>({})
  const [downloading, setDownloading] = useState<string | null>(null)

  const load = async () => {
    setErr(null)
    try {
      const [poRes, matRes, vendorRes] = await Promise.all([
        apiGet<{ pos: RawPo[] }>('/raw-materials/po'),
        apiGet<{ items: { _id: string; name: string }[] }>('/raw-materials'),
        apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
      ])
      const loaded = poRes.pos ?? []
      setPos(loaded)
      setNameMap(new Map((matRes.items ?? []).map(m => [m._id, m.name])))
      setVendors(vendorRes.vendors ?? [])
      const init: Record<string, PoLine[]> = {}
      for (const po of loaded) if (po.status === 'draft') init[po._id] = (po.lines ?? []).map(l => ({ ...l }))
      setDraftLines(init)
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to load POs.')
    } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  const generateDrafts = async () => {
    setGenErr(null); setGenerating(true)
    try { await apiPost('/raw-materials/po/draft'); await load() }
    catch (e: unknown) { setGenErr(e instanceof Error ? e.message : 'Failed to generate drafts.') }
    finally { setGenerating(false) }
  }

  const submitAdhoc = async (e: React.FormEvent) => {
    e.preventDefault(); setAdhocErr(null)
    const qty = Number(adhoc.qty)
    if (!adhoc.vendorId || !adhoc.materialId || !(qty > 0)) { setAdhocErr('Pick vendor, item and qty > 0.'); return }
    setAdhocBusy(true)
    try {
      await apiPost('/raw-materials/po/adhoc', { vendorId: adhoc.vendorId, lines: [{ materialId: adhoc.materialId, qtyOrdered: qty }] })
      setAdhoc({ vendorId: '', materialId: '', qty: '' }); await load()
    } catch (e: unknown) { setAdhocErr(e instanceof Error ? e.message : 'Failed to create PO.') }
    finally { setAdhocBusy(false) }
  }

  const updateLineQty = (poId: string, idx: number, qty: number) =>
    setDraftLines(prev => ({ ...prev, [poId]: (prev[poId] ?? []).map((l, i) => i === idx ? { ...l, qtyOrdered: qty } : l) }))

  const saveLines = async (poId: string) => {
    setRowErr(p => ({ ...p, [poId]: '' })); setSaving(poId)
    try { await apiPatch(`/raw-materials/po/${poId}`, { lines: draftLines[poId] ?? [] }); await load() }
    catch (e: unknown) { setRowErr(p => ({ ...p, [poId]: e instanceof Error ? e.message : 'Failed to save.' })) }
    finally { setSaving(null) }
  }

  const approvePo = async (poId: string) => {
    setRowErr(p => ({ ...p, [poId]: '' })); setApproving(poId)
    try { await apiPost(`/raw-materials/po/${poId}/approve`); await load() }
    catch (e: unknown) { setRowErr(p => ({ ...p, [poId]: e instanceof Error ? e.message : 'Failed to approve.' })) }
    finally { setApproving(null) }
  }

  const handleDownload = async (po: RawPo) => {
    setRowErr(p => ({ ...p, [po._id]: '' })); setDownloading(po._id)
    try { await downloadPdf(po._id, po.poNumber) }
    catch (e: unknown) { setRowErr(p => ({ ...p, [po._id]: e instanceof Error ? e.message : 'Download failed.' })) }
    finally { setDownloading(null) }
  }

  const statusPill = (status: RawPo['status']) => {
    const map: Record<RawPo['status'], string> = {
      draft: 'bg-amber-100 text-amber-700', approved: 'bg-blue-100 text-blue-700', sent: 'bg-green-100 text-green-700',
      partially_received: 'bg-orange-100 text-orange-700', received: 'bg-teal-100 text-teal-700',
    }
    return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status.replace('_', ' ')}</span>
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading POs…</div>
  const canApprove = ['plant_manager', 'inventory_manager'].some(r => user?.roles.includes(r as any))

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Raw Material Purchase Orders</h1>
      <div className="flex flex-wrap gap-3">
        <a href="/admin" className="text-sm text-blue-600">← System Admin</a>
        <a href="/raw-materials" className="text-sm text-blue-600">→ Raw Materials Stock</a>
        <a href="/raw-materials/invoices" className="text-sm font-medium text-blue-600">+ Ingest Invoice PDF</a>
      </div>
      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-sm font-medium text-gray-700">Generate draft POs from low-stock materials</p>
        <p className="text-xs text-gray-400">One PO per vendor for raw materials below par level that have a preferred vendor.</p>
        {genErr && <p className="text-xs text-red-600">{genErr}</p>}
        <button onClick={generateDrafts} disabled={generating}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {generating ? 'Generating…' : 'Generate drafts from low stock'}</button>
      </div>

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
              {adhocBusy ? 'Creating…' : 'Create draft PO'}</button>
          </div>
          {adhocErr && <p className="text-xs text-red-600">{adhocErr}</p>}
        </form>
      </div>

      {pos.length === 0 && <p className="text-sm text-gray-400">No purchase orders yet.</p>}

      {pos.map(po => (
        <div key={po._id} className="bg-white rounded-lg p-4 shadow-sm space-y-3">
          <div className="flex justify-between items-start">
            <div>
              <p className="text-sm font-semibold text-gray-900">{po.poNumber}</p>
              <p className="text-xs text-gray-500">{po.vendorId?.name ?? '—'} · {new Date(po.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</p>
            </div>
            {statusPill(po.status)}
          </div>

          {(po.lines ?? []).length > 0 ? (
            <div className="border border-gray-100 rounded-lg overflow-hidden">
              <table className="w-full text-sm">
                <thead><tr className="bg-gray-50 border-b border-gray-100">
                  <th className="text-left px-3 py-2 text-xs font-medium text-gray-500">Material</th>
                  <th className="text-right px-3 py-2 text-xs font-medium text-gray-500">Ordered</th>
                </tr></thead>
                <tbody>
                  {(po.status === 'draft' ? (draftLines[po._id] ?? po.lines) : po.lines).map((line, idx) => (
                    <tr key={idx} className="border-t border-gray-50">
                      <td className="px-3 py-2 text-gray-700 text-xs">{nameMap.get(line.materialId) ?? line.materialId}</td>
                      <td className="px-3 py-2 text-right">
                        {po.status === 'draft'
                          ? <input type="number" min={0} value={draftLines[po._id]?.[idx]?.qtyOrdered ?? line.qtyOrdered}
                              onChange={e => updateLineQty(po._id, idx, Number(e.target.value))}
                              className="w-20 border border-gray-200 rounded px-2 py-0.5 text-sm text-right tabular-nums" />
                          : <span className="tabular-nums text-gray-900">{line.qtyOrdered}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="text-xs text-gray-400">No lines on this PO.</p>}

          {rowErr[po._id] && <p className="text-xs text-red-600">{rowErr[po._id]}</p>}

          {po.status === 'draft' && (
            <div className="space-y-2">
              <button onClick={() => saveLines(po._id)} disabled={saving === po._id}
                className="w-full border border-gray-200 text-gray-700 rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                {saving === po._id ? 'Saving…' : 'Save quantities'}</button>
              {canApprove && (
                <button onClick={() => approvePo(po._id)} disabled={approving === po._id}
                  className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
                  {approving === po._id ? 'Approving…' : 'Approve'}</button>
              )}
            </div>
          )}

          {(po.status === 'approved' || po.status === 'sent') && (
            <button onClick={() => handleDownload(po)} disabled={downloading === po._id}
              className="w-full border border-blue-200 text-blue-600 rounded-lg py-2 text-sm font-medium disabled:opacity-40">
              {downloading === po._id ? 'Downloading…' : 'Download PDF'}</button>
          )}
          {(po.status === 'approved' || po.status === 'sent') && (
            <p className="text-[11px] text-gray-400">Receive these goods on the Raw Materials Stock page (inwarding).</p>
          )}
        </div>
      ))}
    </div>
  )
}
