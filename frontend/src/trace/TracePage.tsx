import { useState } from 'react'
import { apiGet, apiGetBlob } from '../api/client'

interface Trace {
  company: { legalName?: string; gstin?: string }
  job: any
  grain: { variety: string | null; lotTracked: boolean }
  timeline: any[]
  millRuns: any[]
  subLots: any[]
  materialUsage: any[]
  flags: { system: any[]; stockVariety: any[] }
  dispatch: any | null
}

const pretty = (s: unknown) => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
const dt = (v: unknown) => {
  if (!v) return '—'
  const d = new Date(v as any)
  return isNaN(d.getTime()) ? '—' : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}
const kvPairs = (o: Record<string, unknown>) =>
  Object.entries(o || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')

function Card({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="bg-white rounded-lg p-3 shadow-sm">
      <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
        {title}{count !== undefined && <span className="text-gray-400 font-normal"> · {count}</span>}
      </h2>
      {children}
    </section>
  )
}
function Field({ k, v }: { k: string; v: React.ReactNode }) {
  return <p className="text-sm text-gray-800"><span className="text-gray-400">{k}: </span>{v ?? '—'}</p>
}

export default function TracePage() {
  const [code, setCode] = useState('')
  const [trace, setTrace] = useState<Trace | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [pdfBusy, setPdfBusy] = useState(false)

  const search = async () => {
    const c = code.trim()
    if (!c) return
    setLoading(true); setErr(null); setTrace(null)
    try {
      setTrace(await apiGet<Trace>(`/trace/${encodeURIComponent(c)}`))
    } catch (e: any) {
      setErr(String(e?.message).includes('not_found')
        ? `No batch found for "${c}". Try the batch code or the short ID (e.g. SH-7).`
        : "Couldn't load the trace — check the backend connection.")
    } finally { setLoading(false) }
  }

  const downloadPdf = async () => {
    if (!trace) return
    setPdfBusy(true)
    try {
      const c = (trace.job.batchCode || trace.job.shortId || code).trim()
      const blob = await apiGetBlob(`/trace/${encodeURIComponent(c)}/pdf`)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `trace-${c}.pdf`; a.click()
      URL.revokeObjectURL(url)
    } catch { setErr("Couldn't generate the PDF report.") }
    finally { setPdfBusy(false) }
  }

  const job = trace?.job

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">Traceability</h1>
      <p className="text-xs text-gray-400">Enter a batch code or short ID to see the full chronology for that batch.</p>

      <div className="bg-white rounded-lg p-3 shadow-sm flex gap-2">
        <input className="border border-gray-200 rounded px-2 py-1.5 text-sm flex-1" placeholder="Batch code or short ID (e.g. SH-7)"
          value={code} onChange={e => setCode(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} />
        <button onClick={search} disabled={loading}
          className="bg-gray-900 text-white rounded-lg px-4 py-1.5 text-sm font-semibold disabled:opacity-50">
          {loading ? 'Tracing…' : 'Trace'}</button>
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      {trace && job && (
        <>
          <Card title="Batch">
            <div className="flex justify-between items-start">
              <div className="space-y-0.5">
                <Field k="Batch code" v={job.batchCode || <span className="text-gray-400">not released</span>} />
                <Field k="Short ID" v={job.shortId} />
                <Field k="Product" v={job.product} />
                <Field k="Quantity" v={`${job.qty ?? '—'} ${job.unit ?? ''}`} />
                <Field k="Status" v={pretty(job.status)} />
                <Field k="Client" v={job.clientName} />
                <Field k="PO number" v={job.poNumber} />
                <Field k="Client SKU" v={job.clientSku} />
                <Field k="Mfg date" v={dt(job.mfgDate)} />
                <Field k="Expiry date" v={dt(job.expiryDate)} />
                <Field k="MRP" v={job.mrp != null ? `₹${job.mrp}` : '—'} />
              </div>
              <button onClick={downloadPdf} disabled={pdfBusy}
                className="shrink-0 text-xs font-semibold text-blue-600 border border-blue-200 rounded px-3 py-1.5 disabled:opacity-50">
                {pdfBusy ? 'Generating…' : '↓ PDF report'}</button>
            </div>
            <p className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1 mt-2">
              Grain: <b>{trace.grain.variety ?? '—'}</b> (variety only). Physical grain-lot tracing is pending the grain inwarding module.
            </p>
          </Card>

          <Card title="Process timeline" count={trace.timeline.length}>
            {trace.timeline.length === 0 && <p className="text-sm text-gray-400">No steps recorded.</p>}
            <ol className="space-y-2">
              {trace.timeline.map((s, i) => (
                <li key={i} className="border-l-2 border-gray-200 pl-3">
                  <p className="text-sm font-medium text-gray-800">{pretty(s.taskType)} <span className="text-gray-400 font-normal">· {pretty(s.status)}</span></p>
                  <p className="text-xs text-gray-500">{pretty(s.roleRequired)} · {s.assignedToName || '—'} · {dt(s.startedAt)} → {dt(s.completedAt)}{s.durationMinutes != null ? ` (${s.durationMinutes} min)` : ''}</p>
                  {s.notes && <p className="text-xs text-gray-600 mt-0.5">{s.notes}</p>}
                  {kvPairs(s.completionData).length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {kvPairs(s.completionData).map(([k, v]) => (
                        <span key={k} className="text-[10px] bg-gray-100 text-gray-600 rounded px-1.5 py-0.5">{pretty(k)}: {typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </Card>

          <Card title="Mill conditions" count={trace.millRuns.length}>
            {trace.millRuns.length === 0 && <p className="text-sm text-gray-400">No mill runs recorded.</p>}
            <div className="space-y-2">
              {trace.millRuns.map((m, i) => (
                <div key={i} className="text-xs text-gray-600">
                  <p className="text-sm font-medium text-gray-800">Mill #{m.millNumber} <span className="text-gray-400 font-normal">· {pretty(m.status)}</span></p>
                  {m.setup && <p>Setup: {kvPairs(m.setup).map(([k, v]) => `${k}=${v}`).join(', ')}</p>}
                  {(m.inRunChecks || []).map((c: any, j: number) => (
                    <p key={j}>In-run {dt(c.at)}: temp {c.temperature}°, {c.fineness}{c.remedied ? `, ${c.action}` : ''}{c.notes ? ` — ${c.notes}` : ''}</p>
                  ))}
                  {m.postClean && <p>Post-clean: {m.postClean.cleaned ? 'done' : 'pending'}{m.postClean.note ? ` — ${m.postClean.note}` : ''}</p>}
                </div>
              ))}
            </div>
          </Card>

          <Card title="Sub-lots" count={trace.subLots.length}>
            {trace.subLots.length === 0 && <p className="text-sm text-gray-400">None.</p>}
            {trace.subLots.map((s, i) => (
              <p key={i} className="text-xs text-gray-600">#{s.index} · {s.drumCount} drum(s) · {s.quality} · {pretty(s.status)}{s.notes ? ` · ${s.notes}` : ''}</p>
            ))}
          </Card>

          <Card title="Packing materials used" count={trace.materialUsage.length}>
            {trace.materialUsage.length === 0 && <p className="text-sm text-gray-400">No movements recorded against this batch.</p>}
            {trace.materialUsage.map((u, i) => (
              <p key={i} className="text-xs text-gray-600">{u.materialId?.name || '—'}{u.materialId?.size ? ` (${u.materialId.size})` : ''} · {u.delta} {u.materialId?.unit || ''} · {pretty(u.reason)} · {dt(u.createdAt)}</p>
            ))}
          </Card>

          <Card title="Flags & alerts" count={trace.flags.system.length + trace.flags.stockVariety.length}>
            {trace.flags.system.length + trace.flags.stockVariety.length === 0 && <p className="text-sm text-gray-400">No flags raised against this batch.</p>}
            {trace.flags.system.map((f, i) => (
              <p key={i} className="text-xs text-gray-700">[{pretty(f.type)} · {f.severity} · {pretty(f.status)}] {f.message} <span className="text-gray-400">· {dt(f.createdAt)}</span></p>
            ))}
            {trace.flags.stockVariety.map((f, i) => (
              <p key={i} className="text-xs text-gray-400">(variety-level) {f.grainVariety} declared empty by {f.declaredByName || '—'} · {pretty(f.status)} · {dt(f.createdAt)}</p>
            ))}
          </Card>

          <Card title="Dispatch (forward leg)">
            {!trace.dispatch ? <p className="text-sm text-gray-400">Not yet dispatched.</p> : (
              <div className="space-y-0.5">
                <Field k="Challan / Invoice" v={`${trace.dispatch.challanNo || '—'} / ${trace.dispatch.invoiceNo || '—'}`} />
                <Field k="Dispatched" v={`${dt(trace.dispatch.dispatchedAt)} · by ${trace.dispatch.dispatchedBy || '—'}`} />
                <Field k="Driver" v={`${trace.dispatch.driverName || '—'} ${trace.dispatch.driverPhone || ''}`} />
                <Field k="Truck" v={trace.dispatch.truckPlate} />
                <Field k="Totals" v={`${trace.dispatch.cartons ?? '—'} cartons · ${trace.dispatch.units ?? '—'} units · ${trace.dispatch.weightKg ?? '—'} kg`} />
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
