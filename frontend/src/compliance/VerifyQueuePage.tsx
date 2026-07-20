import { useEffect, useState, useCallback } from 'react'
import { BadgeCheck, Loader2 } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage, apiErrorCode } from '../api/client'
import type { LogEntry } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate } from './types'

// Work recorded by other people, waiting on a role this user holds. The verifier sees WHAT was
// attested — ticks, answers, photos — not just a title, because a pass on a title alone is a
// rubber stamp. A fail cannot be submitted without a reason: it becomes the worker's instruction.
export default function VerifyQueuePage() {
  const [items, setItems] = useState<LogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [failing, setFailing] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setItems((await apiGet<{ items: LogEntry[] }>('/compliance/to-verify')).items)
      setErr(null)
    } catch (e) {
      // Without this, a failed request rendered the same empty state as a genuinely clear queue —
      // "Nothing waiting on you" when the request actually failed.
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const decide = async (id: string, decision: 'pass' | 'fail', failReason?: string) => {
    setBusy(id); setErr(null)
    try {
      await apiPost(`/compliance/logs/${id}/verify`, { decision, failReason })
      setFailing(null); setReason('')
      await load()
    } catch (e) {
      setErr(apiErrorMessage(e))
      // A 409 means a colleague verified this first — normal on a shared queue, same for pass or
      // fail. Reload so the now-stale row leaves the list instead of 409ing forever on retry.
      if (apiErrorCode(e) === 'already_decided') await load()
    } finally { setBusy(null) }
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">To verify</h1>
      <p className="text-sm text-gray-500 mb-5">
        Work recorded by others, waiting on your sign-off. You cannot verify your own work.
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}
      {!loading && !err && items.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <BadgeCheck className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing waiting on you.</div>
        </div>
      )}

      <div className="space-y-3">
        {items.map(l => (
          <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[l.type]}`}>
                {TYPE_LABEL[l.type].split(' ')[0]}
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                <div className="text-xs text-gray-400">
                  {l.performedByName || 'Worker'} · recorded {fmtDate(l.performedAt)}
                  {(l.attempt ?? 1) > 1 ? ` · attempt ${l.attempt}` : ''}
                </div>
              </div>
            </div>

            {(l.checklist?.length || l.answers?.length) ? (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {l.checklist?.map((c, i) => (
                  <span key={`c${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    c.checked ? 'bg-gray-100 text-gray-500' : 'bg-amber-100 text-amber-700'}`}>
                    {c.checked ? '✓' : '✕'} {c.label}
                  </span>
                ))}
                {l.answers?.map((a, i) => (
                  <span key={`a${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    a.answer === 'yes' ? 'bg-gray-100 text-gray-500'
                      : a.answer === 'no' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                    {a.label} — {a.answer === '' ? 'unanswered' : a.answer === 'yes' ? 'Yes' : 'No'}
                  </span>
                ))}
              </div>
            ) : null}

            {l.notes && <div className="text-sm text-gray-500 mt-2">{l.notes}</div>}

            {l.photos && l.photos.length > 0 && (
              <div className="flex gap-1.5 mt-2">
                {l.photos.slice(0, 4).map((p, i) => (
                  <a key={i} href={p.url} target="_blank" rel="noreferrer"
                    className="w-11 h-11 rounded border border-gray-200 overflow-hidden bg-gray-50">
                    <img src={p.url} alt="evidence" className="w-full h-full object-cover"
                      onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
                  </a>
                ))}
              </div>
            )}

            {failing === l._id ? (
              <div className="mt-3">
                <label className="text-xs font-medium text-red-600 block">Why did it fail? — required</label>
                <textarea className="border border-red-300 rounded-lg px-2.5 py-2 text-sm w-full mt-1" rows={2}
                  value={reason} onChange={e => setReason(e.target.value)}
                  placeholder="What was wrong, and what should be redone" />
                <div className="text-[11px] text-gray-400 mt-0.5">The worker sees this on their rework item.</div>
                <div className="flex gap-2 mt-2">
                  <button onClick={() => { setFailing(null); setReason('') }}
                    className="flex-1 border border-gray-200 rounded-lg py-2 text-sm hover:bg-gray-50">Cancel</button>
                  <button disabled={!reason.trim() || busy === l._id}
                    onClick={() => decide(l._id, 'fail', reason.trim())}
                    className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">
                    Fail &amp; send back
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2 mt-3">
                <button disabled={busy === l._id} onClick={() => decide(l._id, 'pass')}
                  className="flex-1 bg-emerald-600 text-white rounded-lg py-2 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                  {busy === l._id ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Pass
                </button>
                <button onClick={() => { setFailing(l._id); setReason('') }}
                  className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm hover:bg-red-700">Fail</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
