import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

// The Andon board behind the Watch Tower's "Live alarms board →" link: open SystemFlags
// for this org that need a human now. Managers see all; the API filters by audience/role.
interface SystemFlag {
  _id: string
  type: string
  severity: 'info' | 'warning' | 'critical'
  audience: string[]
  message: string
  source: string
  payload?: Record<string, unknown>
  status: 'open' | 'acknowledged' | 'resolved'
  createdAt: string
  // Live-computed conditions (e.g. a PO that can't be filled from stock). Read-only: they clear on
  // their own when the underlying stock/PO changes, so there's nothing to acknowledge or resolve.
  derived?: boolean
}

const sevColor = (s: SystemFlag['severity']) =>
  s === 'critical' ? 'bg-red-100 text-red-800 border-red-300'
  : s === 'warning' ? 'bg-amber-100 text-amber-800 border-amber-300'
  : 'bg-blue-50 text-blue-700 border-blue-200'

const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`
}

// The board renders a capped, critical-first slice; `total` is the full open count so we can note
// how many are hidden. Older/lower-severity alarms surface as the shown ones get resolved.
interface FlagsResponse { flags: SystemFlag[]; total: number; limit: number }

export default function FlagsPage() {
  const [data, setData] = useState<FlagsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const flags = data?.flags ?? null

  const load = useCallback(() => {
    apiGet<FlagsResponse>('/flags').then(setData).catch(e => setError(String(e)))
  }, [])

  useEffect(() => {
    let live = true
    const run = () => apiGet<FlagsResponse>('/flags').then(d => live && setData(d)).catch(e => live && setError(String(e)))
    run()
    const id = setInterval(run, 45_000) // 45s poll, same cadence as the tower
    return () => { live = false; clearInterval(id) }
  }, [])

  const act = async (id: string, verb: 'acknowledge' | 'resolve') => {
    setBusy(id)
    try { await apiPost(`/flags/${id}/${verb}`); load() }
    catch (e) { setError(String(e)) }
    finally { setBusy(null) }
  }

  if (error) return <div className="p-6 text-red-600">Alarms unavailable: {error}</div>
  if (!flags) return <div className="p-6 text-gray-500">Loading alarms…</div>

  return (
    <div className="p-4 md:p-6 space-y-4">
      <h1 className="text-xl font-semibold text-gray-800">Live Alarms</h1>
      {flags.length === 0 ? (
        <div className="rounded-lg bg-green-50 text-green-700 px-4 py-6 text-center">
          No open alarms — nothing needs a human right now.
        </div>
      ) : (
        <>
        {data && data.total > flags.length && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-2 text-sm">
            Showing the top {flags.length} of {data.total} open alarms (most critical first). Resolve some to reveal the rest.
          </div>
        )}
        <div className="rounded-lg border border-gray-200 divide-y">
          {flags.map(f => (
            <div key={f._id} className={`px-4 py-3 flex items-start justify-between gap-4 border-l-4 ${sevColor(f.severity)}`}>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs uppercase font-bold tracking-wide">{f.severity}</span>
                  <span className="text-xs text-gray-500">· {f.type} · {f.source} · {f.derived ? 'live' : ago(f.createdAt)}</span>
                </div>
                <div className="font-medium mt-0.5">{f.message}</div>
                {f.status === 'acknowledged' && <div className="text-xs mt-0.5 opacity-70">acknowledged — someone is on it</div>}
                {f.derived && <div className="text-xs mt-0.5 opacity-70">clears automatically once stock is received or the PO ships</div>}
              </div>
              <div className="flex gap-2 whitespace-nowrap">
                {/* Derived flags are read-only — the condition, not a person, closes them. */}
                {!f.derived && f.status === 'open' && (
                  <button onClick={() => act(f._id, 'acknowledge')} disabled={busy === f._id}
                    className="text-xs px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50">
                    Acknowledge
                  </button>
                )}
                {!f.derived && (
                  <button onClick={() => act(f._id, 'resolve')} disabled={busy === f._id}
                    className="text-xs px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50">
                    Resolve
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        </>
      )}
    </div>
  )
}
