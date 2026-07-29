import { useEffect, useState, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { Plus, AlertOctagon, Eye, BadgeCheck, ImageIcon } from 'lucide-react'
import { apiGet } from '../api/client'
import LogEntryModal from './LogEntryModal'
import type { ComplianceType, LogEntry } from './types'
import { TYPE_LABEL, fmtDate, rupees, VERIFY_LABEL } from './types'

const BLURB: Record<ComplianceType, string> = {
  maintenance: 'Preventive service on a schedule, plus reactive repairs logged as they happen.',
  hygiene: 'Cleaning & sanitation records by zone. Workers log assigned cleaning from “My Compliance”; verify it here.',
  pest: 'Contracted pest-control visits and any ad-hoc sightings your team reports.',
  general: 'Recurring upkeep that isn’t maintenance, hygiene or pest — logged by zone and verified here.',
}

export default function ComplianceRegisterPage({ type }: { type: ComplianceType }) {
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try { setLogs((await apiGet<{ logs: LogEntry[] }>(`/compliance/logs?type=${type}`)).logs) }
    finally { setLoading(false) }
  }, [type])
  useEffect(() => { load() }, [load])

  const adhocLabel = type === 'maintenance' ? 'Log a breakdown / repair' : type === 'pest' ? 'Log a sighting' : type === 'general' ? 'Log an activity' : 'Log cleaning'
  const AdhocIcon = type === 'maintenance' ? AlertOctagon : type === 'pest' ? Eye : Plus

  return (
    <div className="max-w-4xl mx-auto px-4 py-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <h1 className="text-xl font-bold">{TYPE_LABEL[type]}</h1>
        <button onClick={() => setModal(true)}
          className="bg-indigo-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-indigo-700 flex items-center gap-1.5 shrink-0">
          <AdhocIcon className="w-4 h-4" /> <span className="hidden sm:inline">{adhocLabel}</span><span className="sm:hidden">Log</span>
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-5">{BLURB[type]}</p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && logs.length === 0 && <div className="text-sm text-gray-400 py-10 text-center">No entries yet.</div>}

      <div className="space-y-2">
        {logs.map(l => (
          <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-gray-500">{fmtDate(l.performedAt)}</span>
              {l.target && <span className="font-medium text-sm">{l.target}</span>}
              {l.details?.kind && <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-100 text-sky-700">{l.details.kind}</span>}
              {l.verifyState
                ? <span className={`text-[11px] px-2 py-0.5 rounded-full ${
                    l.verifyState === 'failed' ? 'bg-red-100 text-red-700'
                      : l.verifyState === 'awaiting' ? 'bg-amber-100 text-amber-700'
                        : l.verifyState === 'passed' ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-gray-100 text-gray-500'}`}>
                    {VERIFY_LABEL[l.verifyState]}{(l.attempt ?? 1) > 1 ? ` · attempt ${l.attempt}` : ''}
                  </span>
                : <span className={`text-[11px] px-2 py-0.5 rounded-full ${l.result === 'fail' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-500'}`}>
                    {l.result === 'fail' ? 'Fail' : 'OK'}
                  </span>}
              <span className="ml-auto text-xs text-gray-400">{l.externalPerformer || l.performedByName || ''}</span>
            </div>

            {/* type-specific detail line */}
            <div className="text-sm text-gray-600 mt-1">
              {type === 'maintenance' && [l.details?.partsReplaced, l.details?.downtimeMinutes ? `${l.details.downtimeMinutes} min down` : null].filter(Boolean).join(' · ')}
              {type === 'hygiene' && [l.details?.cleaningAgent, l.details?.method].filter(Boolean).join(' · ')}
              {type === 'pest' && [l.details?.stationsChecked, l.details?.activityFound, l.details?.actionTaken].filter(Boolean).join(' · ')}
            </div>
            {l.notes && <div className="text-sm text-gray-500 mt-0.5">{l.notes}</div>}
            {l.verifyState === 'failed' && l.failReason && (
              <div className="text-[13px] text-red-600 mt-1">Failed: “{l.failReason}”</div>
            )}

            {/* checklist attested at the time — unticked items are the auditor's interest, so they read loud */}
            {l.checklist && l.checklist.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {l.checklist.map((c, i) => (
                  <span key={i} className={`text-[11px] px-2 py-0.5 rounded-full ${c.checked ? 'bg-gray-100 text-gray-500' : 'bg-amber-100 text-amber-700'}`}>
                    {c.checked ? '✓' : '✕'} {c.label}
                  </span>
                ))}
              </div>
            )}

            {/* yes/no answers — a No is a substantive finding, so it reads red; blank reads amber */}
            {l.answers && l.answers.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {l.answers.map((a, i) => (
                  <span key={i} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    a.answer === 'yes' ? 'bg-gray-100 text-gray-500'
                      : a.answer === 'no' ? 'bg-red-100 text-red-700'
                        : 'bg-amber-100 text-amber-700'}`}>
                    {a.label} — {a.answer === '' ? 'unanswered' : a.answer === 'yes' ? 'Yes' : 'No'}
                  </span>
                ))}
              </div>
            )}

            <div className="flex items-center gap-3 mt-2 flex-wrap">
              {l.details?.cost != null && <span className="text-xs text-gray-500">Cost {rupees(l.details.cost)}</span>}
              {l.photos && l.photos.length > 0 && (
                <div className="flex items-center gap-1">
                  {l.photos.slice(0, 4).map((p, i) => (
                    <a key={i} href={p.url} target="_blank" rel="noreferrer" className="w-9 h-9 rounded border border-gray-200 overflow-hidden bg-gray-50 grid place-items-center">
                      <img src={p.url} alt="evidence" className="w-full h-full object-cover" onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
                    </a>
                  ))}
                  <span className="text-[11px] text-gray-400 flex items-center gap-0.5"><ImageIcon className="w-3 h-3" />{l.photos.length}</span>
                </div>
              )}
              <div className="ml-auto">
                {l.verifyState === 'awaiting'
                  ? <Link to="/compliance/verify" className="text-xs text-indigo-600 hover:underline">Verify →</Link>
                  : l.verifiedAt
                    ? <span className="text-xs text-emerald-700 flex items-center gap-1">
                        <BadgeCheck className="w-3.5 h-3.5" />Verified{l.verifiedByName ? ` by ${l.verifiedByName}` : ''}
                      </span>
                    : null}
              </div>
            </div>
          </div>
        ))}
      </div>

      {modal && <LogEntryModal type={type} title={adhocLabel} onClose={() => setModal(false)} onSaved={() => { setModal(false); load() }} />}
    </div>
  )
}
