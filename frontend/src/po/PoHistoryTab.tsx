import { useEffect, useMemo, useState } from 'react'
import { apiGet } from '../api/client'

// Cross-kind PO history — folded in from the old standalone /purchasing page as the second tab of the
// consolidated Raise/Approve PO page. Adds a free-text search (PO no. / vendor) and a click-through
// detail drawer over what was there before, and honours the server's ₹-gating (`money`): when the
// viewer isn't the plant manager the amounts arrive zeroed and every ₹ surface below is hidden.

type Kind = 'packing' | 'raw' | 'intermediate' | 'whitelabel' | 'consumable'
interface ReceiptLite { photoUrl: string; receivedByName: string; receivedAt: string | null }
interface LineDetail { name: string; qtyOrdered: number; qtyReceived: number; unitCost: number; gstRate: number }
interface PoRow {
  id: string; kind: Kind; poNumber: string; vendorName: string; status: string; open: boolean
  createdAt: string; createdByName: string; lineCount: number; qtyOrdered: number; qtyReceived: number
  subtotal: number; tax: number; total: number; receivedSubtotal: number; receipts?: ReceiptLite[]; lines?: LineDetail[]
}
interface KindSummary { kind: Kind; count: number; total: number }
interface Summary { count: number; openCount: number; subtotal: number; tax: number; total: number; receivedSubtotal: number; byKind: KindSummary[] }
interface VendorOption { id: string; name: string }
interface Report { from: string | null; to: string | null; kind: Kind | 'all'; vendorId: string | null; money: boolean; vendors: VendorOption[]; rows: PoRow[]; summary: Summary }

type Preset = '7d' | '30d' | '90d' | 'all' | 'range'

const IST = 5.5 * 3600 * 1000
const DAY = 24 * 3600 * 1000
const istMidnight = (d: Date) => { const t = new Date(d.getTime() + IST); t.setUTCHours(0, 0, 0, 0); return new Date(t.getTime() - IST) }
const istDateInput = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10)

const fmtDate = (iso: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' })
}
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

const KIND_LABEL: Record<Kind, string> = {
  packing: 'Packing', raw: 'Raw Materials', intermediate: 'Intermediate', whitelabel: 'White-Label', consumable: 'Consumables',
}
const KIND_CHIP: Record<Kind, string> = {
  packing: 'bg-sky-100 text-sky-700', raw: 'bg-amber-100 text-amber-700',
  intermediate: 'bg-violet-100 text-violet-700', whitelabel: 'bg-emerald-100 text-emerald-700',
  consumable: 'bg-rose-100 text-rose-700',
}
const STATUS_CHIP: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-500', pending_approval: 'bg-amber-100 text-amber-700',
  approved: 'bg-blue-100 text-blue-700', sent: 'bg-blue-100 text-blue-700',
  partially_received: 'bg-indigo-100 text-indigo-700', received: 'bg-green-100 text-green-700',
  closed: 'bg-gray-100 text-gray-400',
}

function rangeFor(preset: Preset, fromInput: string, toInput: string): { from?: string; to?: string } {
  if (preset === 'all') return {}
  const now = new Date()
  const mid = istMidnight(now)
  const end = new Date(mid.getTime() + DAY).toISOString() // end of today (IST)
  if (preset === '7d') return { from: new Date(mid.getTime() - 6 * DAY).toISOString(), to: end }
  if (preset === '30d') return { from: new Date(mid.getTime() - 29 * DAY).toISOString(), to: end }
  if (preset === '90d') return { from: new Date(mid.getTime() - 89 * DAY).toISOString(), to: end }
  const from = fromInput ? istMidnight(new Date(fromInput + 'T00:00:00Z')) : undefined
  const to = toInput ? new Date(istMidnight(new Date(toInput + 'T00:00:00Z')).getTime() + DAY) : undefined
  return { from: from?.toISOString(), to: to?.toISOString() }
}

export default function PoHistoryTab() {
  const [kind, setKind] = useState<Kind | 'all'>('all')
  const [preset, setPreset] = useState<Preset>('30d')
  const [fromInput, setFromInput] = useState('')
  const [toInput, setToInput] = useState('')
  const [vendorId, setVendorId] = useState('')
  const [onlyWithReceipts, setOnlyWithReceipts] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<PoRow | null>(null)

  const [report, setReport] = useState<Report | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A vendor selection only makes sense within the current type+date window; changing either resets it.
  useEffect(() => { setVendorId('') }, [kind, preset, fromInput, toInput])

  useEffect(() => {
    const { from, to } = rangeFor(preset, fromInput, toInput)
    if (preset === 'range' && (!from || !to)) return
    const params = new URLSearchParams()
    if (kind !== 'all') params.set('kind', kind)
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    if (vendorId) params.set('vendorId', vendorId)
    setLoading(true); setError(null)
    apiGet<Report>(`/purchasing/pos?${params.toString()}`)
      .then(setReport)
      .catch(e => setError(String(e)))
      .finally(() => setLoading(false))
  }, [kind, preset, fromInput, toInput, vendorId])

  const money = report?.money !== false
  const allRows = report?.rows ?? []
  const q = search.trim().toLowerCase()
  const rows = useMemo(() => allRows.filter(r => {
    if (onlyWithReceipts && (r.receipts?.length ?? 0) === 0) return false
    if (!q) return true
    return `${r.poNumber} ${r.vendorName} ${KIND_LABEL[r.kind]} ${r.status.replace(/_/g, ' ')}`.toLowerCase().includes(q)
  }), [allRows, onlyWithReceipts, q])
  const receiptedCount = useMemo(() => allRows.filter(r => (r.receipts?.length ?? 0) > 0).length, [allRows])
  const s = report?.summary

  const inp = 'border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white'
  const kindTabs: (Kind | 'all')[] = ['all', 'raw', 'intermediate', 'packing', 'whitelabel', 'consumable']

  const tiles = useMemo(() => {
    if (!s) return []
    const t = [{ label: 'Purchase orders', value: s.count.toLocaleString('en-IN'), sub: s.openCount > 0 ? `${s.openCount} still open` : 'all received/closed' }]
    if (money) {
      t.push({ label: 'Order value (incl. tax)', value: rupees(s.total), sub: `${rupees(s.subtotal)} + ${rupees(s.tax)} GST` })
      t.push({ label: 'Received value', value: rupees(s.receivedSubtotal), sub: 'ex-tax, goods in so far' })
    }
    return t
  }, [s, money])

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-500">Every stock purchase order — raw, intermediate, packing, white-label &amp; consumables — raised in the selected window. Tap a row for the full order.</p>

      {/* Type tabs */}
      <div className="flex flex-wrap gap-1">
        {kindTabs.map(k => (
          <button key={k} onClick={() => setKind(k)}
            className={`text-xs px-3 py-1.5 rounded-full border ${kind === k ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
            {k === 'all' ? 'All types' : KIND_LABEL[k]}
          </button>
        ))}
      </div>

      {/* Search + filters */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium text-gray-500 flex-1 min-w-[12rem]">Search
          <input className={`${inp} block mt-0.5 w-full`} placeholder="PO no. or vendor…" value={search} onChange={e => setSearch(e.target.value)} />
        </label>
        <label className="text-xs font-medium text-gray-500">Range
          <select className={`${inp} block mt-0.5`} value={preset} onChange={e => setPreset(e.target.value as Preset)}>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="90d">Last 90 days</option>
            <option value="all">All time</option>
            <option value="range">Custom range…</option>
          </select>
        </label>
        {preset === 'range' && (
          <>
            <label className="text-xs font-medium text-gray-500">From
              <input type="date" className={`${inp} block mt-0.5`} value={fromInput} max={toInput || istDateInput(new Date())} onChange={e => setFromInput(e.target.value)} />
            </label>
            <label className="text-xs font-medium text-gray-500">To
              <input type="date" className={`${inp} block mt-0.5`} value={toInput} min={fromInput} max={istDateInput(new Date())} onChange={e => setToInput(e.target.value)} />
            </label>
          </>
        )}
        <label className="text-xs font-medium text-gray-500">Vendor
          <select className={`${inp} block mt-0.5 max-w-[14rem]`} value={vendorId} onChange={e => setVendorId(e.target.value)} disabled={!report || report.vendors.length === 0}>
            <option value="">All vendors</option>
            {report?.vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium text-gray-600 flex items-center gap-1.5 pb-1.5 cursor-pointer select-none">
          <input type="checkbox" className="rounded border-gray-300" checked={onlyWithReceipts} onChange={e => setOnlyWithReceipts(e.target.checked)} />
          Only with receipts{receiptedCount > 0 ? ` (${receiptedCount})` : ''}
        </label>
      </div>

      {error && <p className="text-sm text-red-600">Couldn’t load purchase orders. {error}</p>}

      {/* Summary tiles */}
      {s && (
        <div className={`grid grid-cols-1 gap-3 ${money ? 'sm:grid-cols-3' : 'sm:grid-cols-1'}`}>
          {tiles.map(t => (
            <div key={t.label} className="bg-white rounded-xl border border-gray-200 p-3">
              <div className="text-[11px] uppercase tracking-wide text-gray-500">{t.label}</div>
              <div className="text-xl font-semibold text-gray-900 mt-0.5 tabular-nums">{t.value}</div>
              <div className="text-[11px] text-gray-400 mt-0.5">{t.sub}</div>
            </div>
          ))}
        </div>
      )}

      {/* Per-type breakdown (all types + money only) */}
      {s && money && kind === 'all' && s.byKind.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {s.byKind.map(k => (
            <div key={k.kind} className="bg-white rounded-lg border border-gray-200 px-3 py-1.5 text-xs flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded-full ${KIND_CHIP[k.kind]}`}>{KIND_LABEL[k.kind]}</span>
              <span className="text-gray-500">{k.count} PO{k.count !== 1 ? 's' : ''}</span>
              <span className="font-semibold text-gray-800 tabular-nums">{rupees(k.total)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Table */}
      {loading ? (
        <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-8 text-center">No purchase orders match these filters.</p>
      ) : (
        <div className="overflow-x-auto bg-white rounded-lg border border-gray-200">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-100">
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">PO No.</th>
                <th className="px-3 py-2 font-medium">Type</th>
                <th className="px-3 py-2 font-medium">Vendor</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium text-right">Lines</th>
                <th className="px-3 py-2 font-medium text-right">Qty ordered</th>
                {money && <th className="px-3 py-2 font-medium text-right">Value (incl. tax)</th>}
                <th className="px-3 py-2 font-medium">Receipts</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} onClick={() => setSelected(r)} className="border-b border-gray-50 last:border-0 cursor-pointer hover:bg-gray-50">
                  <td className="px-3 py-2 whitespace-nowrap text-gray-600">{fmtDate(r.createdAt)}</td>
                  <td className="px-3 py-2 whitespace-nowrap font-mono text-gray-800">{r.poNumber || '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full ${KIND_CHIP[r.kind]}`}>{KIND_LABEL[r.kind]}</span>
                  </td>
                  <td className="px-3 py-2 text-gray-700">{r.vendorName}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full capitalize ${STATUS_CHIP[r.status] ?? 'bg-gray-100 text-gray-500'}`}>
                      {r.status.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right text-gray-600 tabular-nums">{r.lineCount}</td>
                  <td className="px-3 py-2 text-right text-gray-600 tabular-nums">{r.qtyOrdered.toLocaleString('en-IN')}</td>
                  {money && <td className="px-3 py-2 text-right font-medium text-gray-900 tabular-nums">{rupees(r.total)}</td>}
                  <td className="px-3 py-2">
                    {r.receipts && r.receipts.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {r.receipts.map((rc, i) => (
                          <a key={i} href={rc.photoUrl} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}
                            title={`Receipt ${i + 1}${rc.receivedByName ? ` · ${rc.receivedByName}` : ''}${rc.receivedAt ? ` · ${fmtDate(rc.receivedAt)}` : ''}`}
                            className="block h-9 w-9 rounded border border-gray-200 overflow-hidden hover:ring-2 hover:ring-blue-300">
                            <img src={rc.photoUrl} alt={`Receipt ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
                          </a>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-gray-300">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selected && <PoDetailDrawer row={selected} money={money} onClose={() => setSelected(null)} />}
    </div>
  )
}

function PoDetailDrawer({ row, money, onClose }: { row: PoRow; money: boolean; onClose: () => void }) {
  const total = money ? row.total : 0
  return (
    <>
      <div className="fixed inset-0 bg-black/40 z-40" onClick={onClose} />
      <div className="fixed top-0 right-0 bottom-0 w-[min(460px,92vw)] bg-white border-l border-gray-200 z-50 overflow-y-auto p-5 space-y-4">
        <div className="flex justify-between items-start">
          <div>
            <p className="font-mono text-sm font-semibold text-gray-900">{row.poNumber || '—'}</p>
            <p className="text-xs text-gray-500 mt-1 flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded-full ${KIND_CHIP[row.kind]}`}>{KIND_LABEL[row.kind]}</span>
              {row.vendorName} · {fmtDate(row.createdAt)}
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-xl leading-none" aria-label="Close">✕</button>
        </div>

        <span className={`inline-block text-[11px] px-2 py-0.5 rounded-full capitalize ${STATUS_CHIP[row.status] ?? 'bg-gray-100 text-gray-500'}`}>
          {row.status.replace(/_/g, ' ')}
        </span>

        <div className="border border-gray-100 rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-100 text-[11px] text-gray-500">
                <th className="text-left px-3 py-2 font-medium">Item</th>
                <th className="text-right px-2 py-2 font-medium">Ordered</th>
                <th className="text-right px-2 py-2 font-medium">Recv</th>
                {money && <th className="text-right px-2 py-2 font-medium">₹/unit</th>}
                <th className="text-right px-2 py-2 font-medium">GST%</th>
              </tr>
            </thead>
            <tbody>
              {(row.lines ?? []).map((l, i) => (
                <tr key={i} className="border-t border-gray-50">
                  <td className="px-3 py-2 text-gray-700 text-xs">{l.name}</td>
                  <td className="px-2 py-2 text-right tabular-nums text-gray-900">{l.qtyOrdered.toLocaleString('en-IN')}</td>
                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">{l.qtyReceived.toLocaleString('en-IN')}</td>
                  {money && <td className="px-2 py-2 text-right tabular-nums text-gray-900">{l.unitCost || '—'}</td>}
                  <td className="px-2 py-2 text-right tabular-nums text-gray-500">{l.gstRate || 0}</td>
                </tr>
              ))}
              {(row.lines?.length ?? 0) === 0 && (
                <tr><td colSpan={money ? 5 : 4} className="px-3 py-3 text-xs text-gray-400">No line detail on this PO.</td></tr>
              )}
            </tbody>
          </table>
        </div>

        {money && <p className="text-xs text-gray-600 text-right font-medium tabular-nums">Total (incl. GST): {rupees(total)}</p>}

        <p className="text-[11px] text-gray-400 leading-relaxed">
          {row.createdByName ? `Raised by ${row.createdByName}` : 'Raised'} on {fmtDate(row.createdAt)}
          {row.qtyReceived > 0 ? ` · ${row.qtyReceived.toLocaleString('en-IN')} of ${row.qtyOrdered.toLocaleString('en-IN')} received` : ''}
        </p>

        {row.receipts && row.receipts.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Receipt photos</p>
            <div className="flex flex-wrap gap-2">
              {row.receipts.map((rc, i) => (
                <a key={i} href={rc.photoUrl} target="_blank" rel="noreferrer"
                  title={`${rc.receivedByName || ''}${rc.receivedAt ? ` · ${fmtDate(rc.receivedAt)}` : ''}`}
                  className="block h-16 w-16 rounded border border-gray-200 overflow-hidden hover:ring-2 hover:ring-blue-300">
                  <img src={rc.photoUrl} alt={`Receipt ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  )
}
