import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDelete } from '../api/client'
import { skuName } from '../lib/skuName'

interface Line { clientSku: string; productLabel?: string; packSizeGrams?: number; dispatchedUnits: number; unitSellPrice?: number; hsn?: string; gstRate?: number }
interface Challan { _id: string; poNumbers: string[]; clientName?: string; clientShortName?: string | null; clientGstin?: string; status: string; lines: Line[] }

export default function DispatchReviewPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const ids = useMemo(() => (params.get('ids') ?? '').split(',').filter(Boolean), [params])
  const today = useMemo(() => new Date().toISOString().slice(0, 10), [])
  const [challans, setChallans] = useState<Challan[]>([])
  // edits: challanId -> lineIndex -> entered units
  const [edits, setEdits] = useState<Record<string, Record<number, number>>>({})
  const [caps, setCaps] = useState<Record<string, Record<number, number>>>({})
  const [dispatchDate, setDispatchDate] = useState(today)
  const [eway, setEway] = useState(''); const [extInv, setExtInv] = useState('')
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!ids.length) { setErr('No draft dispatch selected.'); return }
    Promise.all(ids.map(id => apiGet<Challan>(`/challans/${id}`)))
      .then(cs => {
        setChallans(cs)
        const e: Record<string, Record<number, number>> = {}, c: Record<string, Record<number, number>> = {}
        cs.forEach(ch => { e[ch._id] = {}; c[ch._id] = {}; ch.lines.forEach((l, i) => { e[ch._id][i] = l.dispatchedUnits; c[ch._id][i] = l.dispatchedUnits }) })
        setEdits(e); setCaps(c)
      })
      .catch(x => setErr(String(x.message ?? x)))
  }, [ids])

  const lineInvalid = (cid: string, i: number) => {
    const v = edits[cid]?.[i]; const cap = caps[cid]?.[i] ?? 0
    return v == null || !Number.isInteger(v) || v < 0 || v > cap
  }
  const anyInvalid = challans.some(ch => ch.lines.some((_, i) => lineInvalid(ch._id, i)))
  const nothing = challans.every(ch => ch.lines.every((_, i) => (edits[ch._id]?.[i] ?? 0) === 0))
  const invoiceMissing = extInv.trim() === ''

  const setLine = (cid: string, i: number, raw: string) =>
    setEdits(prev => ({ ...prev, [cid]: { ...prev[cid], [i]: raw === '' ? NaN : Math.floor(Number(raw)) } }))

  async function saveEdits() {
    for (const ch of challans) {
      const lines = ch.lines.map((_, i) => ({ index: i, dispatchedUnits: edits[ch._id][i] }))
      await apiPatch(`/challans/${ch._id}`, { lines })
    }
  }
  function parseFinalizeError(x: unknown): string {
    let msg = String((x as Error).message ?? x)
    try {
      const j = JSON.parse(msg)
      if (j.error === 'validation') msg = 'Some lines exceed the remaining ordered or packed quantity — correct the highlighted values.'
      else if (j.error === 'po_closed') msg = `PO ${j.poNumber} is already closed.`
      else if (j.error === 'pricing_missing') msg = `Missing price/HSN/GST on: ${(j.skus ?? []).join(', ')}`
      else if (j.error === 'future_dispatch_date') msg = 'Dispatch date can’t be in the future.'
      else if (j.error === 'bad_dispatch_date') msg = 'Enter a valid dispatch date.'
      else if (j.error === 'invoice_required') msg = 'Enter an invoice number before recording the dispatch.'
    } catch { /* raw */ }
    return msg
  }

  // Single action: record the dispatch for every PO. Dispatching NEVER closes a PO — jobs stay open
  // until they're actually dispatched, and a PO auto-completes on its own (maybeCompletePo) only once
  // every one of its jobs is fully dispatched. Closing a PO short is a separate, explicit action on the
  // Dispatch History page.
  async function recordDispatch() {
    setErr(''); setBusy(true)
    try {
      await saveEdits()
      await apiPost('/challans/finalize', {
        challanIds: challans.map(c => c._id),
        dispatchedAt: dispatchDate !== today ? dispatchDate : undefined, // omit for today → keep real time
        ewayBillNo: eway || undefined,
        externalInvoiceNo: extInv.trim(),
      })
      nav('/dispatch-history')
    } catch (x) {
      setErr(parseFinalizeError(x)); setBusy(false)
    }
  }
  async function discard() {
    setErr(''); setBusy(true)
    for (const id of challans.map(c => c._id)) {
      try { await apiDelete(`/challans/${id}`) } catch { /* already gone or dispatched — skip */ }
    }
    nav('/dispatch/new')
  }

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm w-24'
  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Review dispatch</h1>
        <button onClick={() => nav('/dispatch/new')} className="text-sm text-gray-500">← Create Dispatch</button>
      </div>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}
      {challans.map(ch => (
        <div key={ch._id} className="bg-white rounded border p-2 space-y-2">
          <div className="text-sm font-medium" title={ch.clientShortName ? (ch.clientName ?? undefined) : undefined}>PO {ch.poNumbers.join(', ')} · {ch.clientShortName ?? ch.clientName ?? '—'}</div>
          {ch.lines.map((l, i) => (
            <div key={i} className="flex items-center justify-between gap-2">
              <span className="text-xs">{skuName({ productLabel: l.productLabel, clientSku: l.clientSku, packSizeGrams: l.packSizeGrams })} <span className="text-gray-400">(max {caps[ch._id]?.[i] ?? 0})</span></span>
              <input type="number" min={0} max={caps[ch._id]?.[i] ?? 0} className={`${inp} ${lineInvalid(ch._id, i) ? 'border-red-500 bg-red-50' : ''}`}
                value={Number.isNaN(edits[ch._id]?.[i]) ? '' : edits[ch._id]?.[i] ?? ''} onChange={e => setLine(ch._id, i, e.target.value)} />
            </div>
          ))}
        </div>
      ))}
      <div className="bg-white rounded border p-2 space-y-2">
        <label className="text-xs text-gray-500 block">Dispatch date
          <input type="date" max={today} value={dispatchDate} onChange={e => setDispatchDate(e.target.value)}
            className="border border-gray-200 rounded px-2 py-1 text-sm w-full mt-0.5" />
        </label>
        {dispatchDate !== today && <p className="text-[11px] text-amber-600">Back-dating this dispatch to {dispatchDate}.</p>}
        <input className="border border-gray-200 rounded px-2 py-1 text-sm w-full" placeholder="E-way bill no (optional)" value={eway} onChange={e => setEway(e.target.value)} />
        <div>
          <input className={`border rounded px-2 py-1 text-sm w-full ${invoiceMissing ? 'border-red-500 bg-red-50' : 'border-gray-200'}`} placeholder="Invoice no (required)" value={extInv} onChange={e => setExtInv(e.target.value)} />
          {invoiceMissing && <p className="text-[11px] text-red-600 mt-0.5">Invoice number is required — customers use it to match payments.</p>}
        </div>
      </div>
      <div className="flex gap-2">
        <button disabled={busy} onClick={discard} className="flex-1 border border-gray-300 rounded py-2 text-sm">Discard</button>
        <button disabled={busy || anyInvalid || nothing || invoiceMissing} onClick={recordDispatch} className="flex-1 bg-blue-600 disabled:bg-blue-300 text-white rounded py-2 text-sm">Record Dispatch</button>
      </div>
    </div>
  )
}
