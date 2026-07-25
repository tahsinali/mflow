import { useEffect, useState, useCallback } from 'react'
import { BadgeCheck, Loader2 } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage, apiErrorCode } from '../api/client'
import type { LogEntry } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate, rupees } from './types'
import type { Incident } from '../incidents/types'
import { latestAction } from '../incidents/types'

// Everything waiting on this user's sign-off, from BOTH engines: recurring compliance work (pass /
// fail) and incident actions (approve / rework / reject). The verifier sees WHAT was done — ticks,
// answers, photos, materials — not just a title. A rework/fail/reject cannot be submitted without a
// reason; it becomes the doer's instruction.
export default function VerifyQueuePage() {
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [reasonFor, setReasonFor] = useState<string | null>(null)   // id currently entering a reason
  const [reason, setReason] = useState('')
  const [pending, setPending] = useState<'rework' | 'reject' | 'fail' | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [l, i] = await Promise.all([
        apiGet<{ items: LogEntry[] }>('/compliance/to-verify'),
        apiGet<{ items: Incident[] }>('/incidents/to-review'),
      ])
      setLogs(l.items); setIncidents(i.items); setErr(null)
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const clearReason = () => { setReasonFor(null); setReason(''); setPending(null) }

  const decideLog = async (id: string, decision: 'pass' | 'fail', failReason?: string) => {
    setBusy(id); setErr(null)
    try {
      await apiPost(`/compliance/logs/${id}/verify`, { decision, failReason })
      clearReason(); await load()
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (apiErrorCode(e) === 'already_decided') await load()
    } finally { setBusy(null) }
  }

  const decideIncident = async (id: string, decision: 'approve' | 'rework' | 'reject', r?: string) => {
    setBusy(id); setErr(null)
    try {
      await apiPost(`/incidents/${id}/review`, { decision, reason: r })
      clearReason(); await load()
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (apiErrorCode(e) === 'already_decided') await load()
    } finally { setBusy(null) }
  }

  const total = logs.length + incidents.length

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">To review</h1>
      <p className="text-sm text-gray-500 mb-5">
        Work recorded by others, waiting on your sign-off. You cannot review your own work.
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}
      {!loading && !err && total === 0 && (
        <div className="text-center py-16 text-gray-400">
          <BadgeCheck className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing waiting on you.</div>
        </div>
      )}

      <div className="space-y-3">
        {/* ── recurring compliance logs (pass / fail) ─────────────────────────── */}
        {logs.map(l => (
          <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[l.type]}`}>{TYPE_LABEL[l.type].split(' ')[0]}</span>
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                <div className="text-xs text-gray-400">
                  {l.performedByName || 'Worker'} · recorded {fmtDate(l.performedAt)}{(l.attempt ?? 1) > 1 ? ` · attempt ${l.attempt}` : ''}
                </div>
              </div>
            </div>

            {(l.checklist?.length || l.answers?.length) ? (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {l.checklist?.map((c, i) => (
                  <span key={`c${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${c.checked ? 'bg-gray-100 text-gray-500' : 'bg-amber-100 text-amber-700'}`}>
                    {c.checked ? '✓' : '✕'} {c.label}
                  </span>
                ))}
                {l.answers?.map((a, i) => (
                  <span key={`a${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    a.answer === 'yes' ? 'bg-gray-100 text-gray-500' : a.answer === 'no' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                    {a.label} — {a.answer === '' ? 'unanswered' : a.answer === 'yes' ? 'Yes' : 'No'}
                  </span>
                ))}
              </div>
            ) : null}

            {l.notes && <div className="text-sm text-gray-500 mt-2">{l.notes}</div>}
            <PhotoRow photos={l.photos} />

            {reasonFor === l._id && pending === 'fail' ? (
              <ReasonBox tone="red" label="Why did it fail? — required" hint="The worker sees this on their rework item."
                value={reason} onChange={setReason} onCancel={clearReason}
                onSubmit={() => decideLog(l._id, 'fail', reason.trim())} submitLabel="Fail & send back" busy={busy === l._id} />
            ) : (
              <div className="flex gap-2 mt-3">
                <button disabled={busy === l._id} onClick={() => decideLog(l._id, 'pass')}
                  className="flex-1 bg-emerald-600 text-white rounded-lg py-2 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                  {busy === l._id ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Pass
                </button>
                <button onClick={() => { setReasonFor(l._id); setPending('fail'); setReason('') }}
                  className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm hover:bg-red-700">Fail</button>
              </div>
            )}
          </div>
        ))}

        {/* ── incident actions (approve / rework / reject) ────────────────────── */}
        {incidents.map(i => {
          const act = latestAction(i)
          return (
            <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
              <div className="flex items-center gap-3">
                <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[i.type]}`}>{TYPE_LABEL[i.type].split(' ')[0]}</span>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-100 text-sky-700 shrink-0">Incident</span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-sm">{i.location || TYPE_LABEL[i.type]}</div>
                  <div className="text-xs text-gray-400">
                    {act?.byName || 'Worker'} · did {fmtDate(act?.at)}{(i.attempt ?? 1) > 1 ? ` · attempt ${i.attempt}` : ''}
                  </div>
                </div>
              </div>

              {i.notes && <div className="text-xs text-gray-400 mt-1.5">Reported: {i.notes}</div>}
              {act?.notes && <div className="text-sm text-gray-600 mt-1">{act.notes}</div>}
              {act?.cost ? <div className="text-sm text-gray-700 mt-1 tabular-nums">Cost {rupees(act.cost)}</div> : null}
              {act?.materials && act.materials.length > 0 && (
                <div className="text-xs text-gray-500 mt-1">Used: {act.materials.map(m => `${m.item}${m.qty ? ` ×${m.qty}${m.unit ? ' ' + m.unit : ''}` : ''}`).join(', ')}</div>
              )}
              <PhotoRow photos={act?.photos} />

              {reasonFor === i._id && (pending === 'rework' || pending === 'reject') ? (
                <ReasonBox tone={pending === 'reject' ? 'red' : 'amber'}
                  label={pending === 'reject' ? 'Why reject? — required' : 'What should be redone? — required'}
                  hint={pending === 'reject' ? 'Voids the action — no redo.' : 'The doer sees this on their rework item.'}
                  value={reason} onChange={setReason} onCancel={clearReason}
                  onSubmit={() => decideIncident(i._id, pending, reason.trim())}
                  submitLabel={pending === 'reject' ? 'Reject' : 'Send for rework'} busy={busy === i._id} />
              ) : (
                <div className="flex gap-2 mt-3">
                  <button disabled={busy === i._id} onClick={() => decideIncident(i._id, 'approve')}
                    className="flex-1 bg-emerald-600 text-white rounded-lg py-2 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                    {busy === i._id ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Approve
                  </button>
                  <button onClick={() => { setReasonFor(i._id); setPending('rework'); setReason('') }}
                    className="flex-1 bg-amber-500 text-white rounded-lg py-2 text-sm hover:bg-amber-600">Rework</button>
                  <button onClick={() => { setReasonFor(i._id); setPending('reject'); setReason('') }}
                    className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm hover:bg-red-700">Reject</button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function PhotoRow({ photos }: { photos?: { url: string }[] }) {
  if (!photos || photos.length === 0) return null
  return (
    <div className="flex gap-1.5 mt-2">
      {photos.slice(0, 4).map((p, i) => (
        <a key={i} href={p.url} target="_blank" rel="noreferrer" className="w-11 h-11 rounded border border-gray-200 overflow-hidden bg-gray-50">
          <img src={p.url} alt="evidence" className="w-full h-full object-cover" onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
        </a>
      ))}
    </div>
  )
}

function ReasonBox({ tone, label, hint, value, onChange, onCancel, onSubmit, submitLabel, busy }: {
  tone: 'red' | 'amber'; label: string; hint: string; value: string
  onChange: (v: string) => void; onCancel: () => void; onSubmit: () => void; submitLabel: string; busy: boolean
}) {
  const c = tone === 'red' ? { text: 'text-red-600', border: 'border-red-300', btn: 'bg-red-600' } : { text: 'text-amber-600', border: 'border-amber-300', btn: 'bg-amber-500' }
  return (
    <div className="mt-3">
      <label className={`text-xs font-medium block ${c.text}`}>{label}</label>
      <textarea className={`border ${c.border} rounded-lg px-2.5 py-2 text-sm w-full mt-1`} rows={2}
        value={value} onChange={e => onChange(e.target.value)} placeholder="What was wrong, and what should be done" />
      <div className="text-[11px] text-gray-400 mt-0.5">{hint}</div>
      <div className="flex gap-2 mt-2">
        <button onClick={onCancel} className="flex-1 border border-gray-200 rounded-lg py-2 text-sm hover:bg-gray-50">Cancel</button>
        <button disabled={!value.trim() || busy} onClick={onSubmit}
          className={`flex-1 ${c.btn} text-white rounded-lg py-2 text-sm disabled:opacity-50`}>{submitLabel}</button>
      </div>
    </div>
  )
}
