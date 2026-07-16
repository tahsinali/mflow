import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

interface MakeupChild {
  _id: string; shortId: string | null; product: string | null; grainVariety: string | null
  targetUnits: number | null; deliveryDeadline: string | null; clientName: string | null
  parentShortId: string | null; hasProduction: boolean
}

const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''

const codeOf = (e: unknown): string => {
  const raw = e instanceof Error ? e.message : String(e)
  try { return JSON.parse(raw)?.error ?? raw } catch { return raw }
}
const errText = (code: string) => ({
  has_production: 'This makeup has already produced — it can’t be voided (real work would be lost).',
  not_makeup_child: 'This job isn’t a makeup child.',
  not_voidable: 'This job is no longer active, so it can’t be voided.',
  not_found: 'Job not found.',
  reason_required: 'A reason is required.',
} as Record<string, string>)[code] ?? 'Could not void — please try again.'

// Managers void a phantom makeup child — one spawned off a wrong figure (e.g. a mistyped milled
// amount). Voiding cancels the child, drops its floor tasks, and reverses the parent's makeup
// accounting. A child that has already produced anything is shown but locked (backend refuses).
export default function MakeupJobsPage() {
  const [rows, setRows] = useState<MakeupChild[]>([])
  const [loading, setLoading] = useState(true)
  const [voiding, setVoiding] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = async () => {
    setLoading(true)
    try { setRows((await apiGet<{ children: MakeupChild[] }>('/jobs/makeup')).children) }
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  const voidChild = async (id: string) => {
    setBusy(id); setErr(null)
    try {
      await apiPost(`/jobs/${id}/void-makeup`, { reason })
      setVoiding(null); setReason('')
      await load()
    } catch (e) {
      setErr(errText(codeOf(e)))
    } finally { setBusy(null) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Makeup Jobs ({rows.length})</h1>
      <p className="text-xs text-gray-400 -mt-2">
        Active backorder (makeup) children. Void a phantom one — spawned off a wrong figure — to cancel
        it and reverse its parent’s makeup count. Children that have already produced can’t be voided.
      </p>

      {loading && <p className="text-sm text-gray-400">Loading…</p>}
      {err && <p className="text-sm text-red-600">{err}</p>}

      {!loading && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          {rows.map(j => (
            <div key={j._id} className="border-t first:border-t-0 pt-2 mt-2 first:pt-0 first:mt-0">
              <p className="text-sm">
                {j.shortId && <span className="font-semibold text-gray-900">{j.shortId} · </span>}
                {j.product ?? j.grainVariety ?? 'job'}
                {j.parentShortId && <span className="text-gray-400"> — from {j.parentShortId}</span>}
              </p>
              <p className="text-[11px] text-gray-400">
                {[j.targetUnits != null ? `${j.targetUnits} units` : '', j.clientName || '', j.deliveryDeadline ? `🚚 ${fmtDate(j.deliveryDeadline)}` : '']
                  .filter(Boolean).join(' · ')}
              </p>

              {j.hasProduction ? (
                <p className="mt-1 text-[11px] text-amber-700">Has production — can’t be voided</p>
              ) : voiding === j._id ? (
                <div className="mt-1 space-y-1">
                  <input value={reason} onChange={e => setReason(e.target.value)} placeholder="reason (required)" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={() => reason.trim() && voidChild(j._id)} disabled={busy === j._id || !reason.trim()} className="bg-red-600 text-white rounded-lg py-2 text-sm disabled:opacity-40">
                      {busy === j._id ? 'Voiding…' : 'Confirm void'}
                    </button>
                    <button onClick={() => { setVoiding(null); setReason(''); setErr(null) }} className="border rounded-lg py-2 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <button onClick={() => { setVoiding(j._id); setErr(null) }} className="mt-1 text-xs text-red-600">Void makeup</button>
              )}
            </div>
          ))}
          {rows.length === 0 && <p className="text-sm text-gray-400">No active makeup jobs.</p>}
        </div>
      )}
    </div>
  )
}
