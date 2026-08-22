import { useEffect, useState, useCallback } from 'react'
import { Check, CalendarClock, ChevronDown, ChevronUp, Wrench, Loader2, BadgeCheck } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage, apiErrorCode } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LogEntryModal from './LogEntryModal'
import IncidentActionModal from '../incidents/IncidentActionModal'
import { TriageModal, type Assignee } from '../incidents/IncidentsPage'
import { STATUS_META, latestAction } from '../incidents/types'
import type { Incident } from '../incidents/types'
import type { Schedule, LogEntry } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate, ROLE_SHORT } from './types'

// "Who under my watch hasn't done their check yet" — from GET /compliance/verifying.
interface VerifyingRow {
  scheduleId: string; uid: string; who: string; label: string; type: string
  dueAt: string; status: 'overdue' | 'due_today'
}

// How many overdue cards stay expanded before the rest collapse behind a count.
const OVERDUE_PREVIEW = 3

// One personal upkeep hub — open to every role. Collapses the recurring queues (maintenance /
// hygiene / pest) into a single page, sectioned by urgency, and folds in the incidents assigned to
// me. A worker sees only what is theirs and only once actionable; recording completion is one tap.
export default function MyCompliancePage() {
  const { user } = useAuth()
  const [data, setData] = useState<{ overdue: Schedule[]; today: Schedule[]; rework: LogEntry[]; awaiting: LogEntry[] }>(
    { overdue: [], today: [], rework: [], awaiting: [] })
  const [incidents, setIncidents] = useState<{ assigned: Incident[]; reported: Incident[] }>({ assigned: [], reported: [] })
  const [rework, setReworkItem] = useState<LogEntry | null>(null)
  const [active, setActive] = useState<Schedule | null>(null)
  const [actioning, setActioning] = useState<Incident | null>(null)
  const [showAllOverdue, setShowAllOverdue] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  // Verifier-side data — merged onto this page so "My Upkeep" is the one place you look, whether
  // you're the doer, the verifier, or both. See GET /compliance/verifying for why "not done" is
  // shown alongside "awaiting sign-off": an empty awaiting list doesn't mean nobody's behind.
  const isVerifier = (user?.roles ?? []).some(r => ['supervisor', 'ops_manager', 'plant_manager', 'quality_manager'].includes(r))
  const [notDone, setNotDone] = useState<VerifyingRow[]>([])
  const [toVerify, setToVerify] = useState<LogEntry[]>([])
  const [toReview, setToReview] = useState<Incident[]>([])
  const [verifyBusy, setVerifyBusy] = useState<string | null>(null)
  const [reasonFor, setReasonFor] = useState<string | null>(null)
  const [reasonText, setReasonText] = useState('')
  const [extending, setExtending] = useState<string | null>(null)
  const [extended, setExtended] = useState<Set<string>>(new Set())
  const [extendErr, setExtendErr] = useState<string | null>(null)

  // Escalation on an incident I reported that's stalled — same actions as the manager register
  // (/incidents), surfaced here too since this is where a manager actually looks. Assignee list is
  // only fetched for managers (the reassign picker needs it; a non-manager can't see these buttons).
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [reassigning, setReassigning] = useState<Incident | null>(null)
  const [nudging, setNudging] = useState<string | null>(null)
  const [nudged, setNudged] = useState<Set<string>>(new Set())

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [d, inc, nd, tv, tr] = await Promise.all([
        apiGet('/compliance/mine') as Promise<typeof data & { incidents?: unknown[] }>,
        apiGet('/incidents/mine') as Promise<{ assigned: Incident[]; reported: Incident[] }>,
        (isVerifier ? apiGet('/compliance/verifying') : Promise.resolve(null)) as Promise<{ items: VerifyingRow[] } | null>,
        (isVerifier ? apiGet('/compliance/to-verify') : Promise.resolve(null)) as Promise<{ items: LogEntry[] } | null>,
        (isVerifier ? apiGet('/incidents/to-review') : Promise.resolve(null)) as Promise<{ items: Incident[] } | null>,
      ])
      setData({ overdue: d.overdue, today: d.today, rework: d.rework, awaiting: d.awaiting })
      setIncidents({ assigned: inc.assigned, reported: inc.reported })
      setNotDone(nd?.items ?? [])
      setToVerify(tv?.items ?? [])
      setToReview(tr?.items ?? [])
      setErr(null)
    } catch (e) {
      // Without this, a failed request rendered the same "all caught up" empty state as genuinely
      // having nothing due — silently hiding a real error from the floor.
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [isVerifier])
  useEffect(() => { load() }, [load])

  const isMgr = (user?.roles ?? []).some(r => ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'].includes(r))
  useEffect(() => {
    if (isMgr) apiGet<{ assignees: Assignee[] }>('/compliance/assignees').then(r => setAssignees(r.assignees)).catch(() => {})
  }, [isMgr])
  const nudgeIncident = async (id: string) => {
    setNudging(id)
    try { await apiPost(`/incidents/${id}/nudge`); setNudged(prev => new Set(prev).add(id)) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setNudging(null) }
  }

  const clearReason = () => { setReasonFor(null); setReasonText('') }
  const decideLog = async (id: string, decision: 'pass' | 'fail') => {
    setVerifyBusy(id)
    try {
      await apiPost(`/compliance/logs/${id}/verify`, { decision, failReason: decision === 'fail' ? reasonText.trim() : undefined })
      clearReason(); await load()
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (apiErrorCode(e) === 'already_decided') await load()
    } finally { setVerifyBusy(null) }
  }
  const extendRow = async (r: VerifyingRow) => {
    const key = `${r.scheduleId}-${r.uid}-${r.dueAt}`
    setExtending(key); setExtendErr(null)
    try {
      await apiPost('/compliance/extend', { scheduleId: r.scheduleId, uid: r.uid, dueAt: r.dueAt })
      setExtended(prev => new Set(prev).add(key))
    } catch (e) {
      setExtendErr(apiErrorCode(e) === 'already_extended' ? 'Already extended once' : apiErrorMessage(e))
    } finally { setExtending(null) }
  }
  const decideIncident = async (id: string, decision: 'approve' | 'rework') => {
    setVerifyBusy(id)
    try {
      await apiPost(`/incidents/${id}/review`, { decision, reason: decision === 'rework' ? reasonText.trim() : undefined })
      clearReason(); await load()
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (apiErrorCode(e) === 'already_decided') await load()
    } finally { setVerifyBusy(null) }
  }

  const ReworkCard = ({ l }: { l: LogEntry }) => (
    <div className="bg-amber-50 border border-amber-500 rounded-lg p-3 flex items-center gap-3">
      <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500 text-white font-semibold shrink-0">
        Rework{(l.attempt ?? 1) > 2 ? ` ×${(l.attempt ?? 1) - 1}` : ''}
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
        <div className="text-xs text-gray-400">Failed {fmtDate(l.verifiedAt)} by {l.verifiedByName || 'a verifier'}</div>
        <div className="text-[13px] text-amber-700 mt-1 font-medium">“{l.failReason}”</div>
      </div>
      <button onClick={() => setReworkItem(l)}
        className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 shrink-0">Redo</button>
    </div>
  )

  const Card = ({ s }: { s: Schedule }) => (
    <div className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
      <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[s.type]}`}>{TYPE_LABEL[s.type].split(' ')[0]}</span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-sm">{s.title}</div>
        <div className="text-xs text-gray-400">{s.target ? `${s.target} · ` : ''}Due {fmtDate(s.nextDueAt)}</div>
      </div>
      <button onClick={() => setActive(s)}
        className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 flex items-center gap-1.5 shrink-0">
        <Check className="w-4 h-4" /> Do it
      </button>
    </div>
  )

  // An incident assigned to me (or sent back for rework) — I record what I did.
  const IncidentCard = ({ i }: { i: Incident }) => {
    const redo = i.status === 'rework'
    return (
      <div className={`border rounded-lg p-3 flex items-center gap-3 ${redo ? 'bg-amber-50 border-amber-500' : 'bg-white border-gray-200'}`}>
        <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${redo ? 'bg-amber-500 text-white font-semibold' : TYPE_PILL[i.type]}`}>
          {redo ? 'Rework' : TYPE_LABEL[i.type].split(' ')[0]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium text-sm">{i.location || TYPE_LABEL[i.type]}</div>
          <div className="text-xs text-gray-400">{i.notes ? i.notes.slice(0, 60) : `Reported ${fmtDate(i.reportedAt)}`}</div>
          {redo && i.reviewReason && <div className="text-[13px] text-amber-700 mt-1 font-medium">“{i.reviewReason}”</div>}
        </div>
        <button onClick={() => setActioning(i)}
          className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 flex items-center gap-1.5 shrink-0">
          <Wrench className="w-4 h-4" /> {redo ? 'Redo' : 'Do it'}
        </button>
      </div>
    )
  }

  const Section = ({ label, items, tone }: { label: string; items: Schedule[]; tone: string }) => (
    items.length === 0 ? null : (
      <div className="mb-6">
        <div className={`mb-2 text-xs font-semibold uppercase tracking-wide ${tone}`}>{label}</div>
        <div className="space-y-2">{items.map(s => <Card key={s._id} s={s} />)}</div>
      </div>
    )
  )

  const OverdueSection = ({ items }: { items: Schedule[] }) => {
    if (items.length === 0) return null
    const collapsible = items.length > OVERDUE_PREVIEW
    const shown = collapsible && !showAllOverdue ? items.slice(0, OVERDUE_PREVIEW) : items
    return (
      <div className="mb-6">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-red-600">Overdue</span>
          <span className="text-[11px] text-red-600 bg-red-50 rounded-full px-1.5 py-0.5">{items.length}</span>
        </div>
        <div className="space-y-2">{shown.map(s => <Card key={s._id} s={s} />)}</div>
        {collapsible && (
          <button onClick={() => setShowAllOverdue(v => !v)}
            className="mt-2 text-xs text-gray-500 hover:text-gray-700 flex items-center gap-1">
            {showAllOverdue
              ? <><ChevronUp className="w-3.5 h-3.5" /> Show fewer</>
              : <><ChevronDown className="w-3.5 h-3.5" /> Show {items.length - OVERDUE_PREVIEW} more overdue</>}
          </button>
        )}
      </div>
    )
  }

  const empty = !loading && !err && data.overdue.length === 0 && data.today.length === 0
    && data.rework.length === 0 && data.awaiting.length === 0 && incidents.assigned.length === 0 && incidents.reported.length === 0
    && notDone.length === 0 && toVerify.length === 0 && toReview.length === 0

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">My Upkeep</h1>
      <p className="text-sm text-gray-500 mb-5">
        Everything assigned to you — recurring tasks and incidents{isVerifier ? ', plus anything waiting on your sign-off' : ''}. Record each as you do it; this is your record for the auditor.
        {!isMgr && <span className="text-indigo-600"> Snap a photo when it helps show the work.</span>}
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}
      {empty && (
        <div className="text-center py-16 text-gray-400">
          <CalendarClock className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing to do right now. You're all caught up.</div>
        </div>
      )}

      {isVerifier && (notDone.length > 0 || toVerify.length > 0 || toReview.length > 0) && (
        <div className="mb-6 border border-indigo-200 rounded-xl p-3 bg-indigo-50/40">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-indigo-700">
            <BadgeCheck className="w-3.5 h-3.5" /> Verifying
          </div>

          {notDone.length > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-semibold text-gray-500 mb-1.5">Not yet done · {notDone.length}</div>
              {extendErr && <div className="text-xs text-red-600 mb-1">{extendErr}</div>}
              <div className="space-y-1.5">
                {notDone.map((r, i) => {
                  const key = `${r.scheduleId}-${r.uid}-${r.dueAt}`
                  const daysOverdue = Math.max(0, Math.round((Date.now() - new Date(r.dueAt).getTime()) / 86400000))
                  return (
                    <div key={`${key}-${i}`} className="bg-white border border-gray-200 rounded-lg px-3 py-2 flex items-center gap-2 text-sm">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${r.status === 'overdue' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                        {r.status === 'overdue' ? `Overdue ${daysOverdue}d` : 'Due today'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate">{r.label}</div>
                        <div className="text-gray-400 text-[11px]">{r.who} · due {fmtDate(r.dueAt)}</div>
                      </div>
                      {extended.has(key) ? (
                        <span className="text-[11px] text-emerald-600 shrink-0">Extended +3d</span>
                      ) : (
                        <button onClick={() => extendRow(r)} disabled={extending === key}
                          className="text-[11px] text-indigo-600 hover:underline shrink-0 disabled:opacity-50">
                          {extending === key ? 'Extending…' : 'Extend +3d'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {toVerify.length > 0 && (
            <div className="mb-3">
              <div className="text-[11px] font-semibold text-gray-500 mb-1.5">Awaiting your sign-off · {toVerify.length}</div>
              <div className="space-y-2">
                {toVerify.map(l => (
                  <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
                    <div className="flex items-center gap-2">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[l.type]}`}>{TYPE_LABEL[l.type].split(' ')[0]}</span>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                        <div className="text-xs text-gray-400">{l.performedByName || 'Worker'} · recorded {fmtDate(l.performedAt)}</div>
                      </div>
                    </div>
                    {reasonFor === l._id ? (
                      <div className="mt-2">
                        <textarea className="border border-red-300 rounded-lg px-2.5 py-2 text-sm w-full" rows={2}
                          value={reasonText} onChange={e => setReasonText(e.target.value)} placeholder="Why did it fail?" />
                        <div className="flex gap-2 mt-1.5">
                          <button onClick={clearReason} className="flex-1 border border-gray-200 rounded-lg py-1.5 text-sm">Cancel</button>
                          <button disabled={!reasonText.trim() || verifyBusy === l._id} onClick={() => decideLog(l._id, 'fail')}
                            className="flex-1 bg-red-600 text-white rounded-lg py-1.5 text-sm disabled:opacity-50">Fail &amp; send back</button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex gap-2 mt-2">
                        <button disabled={verifyBusy === l._id} onClick={() => decideLog(l._id, 'pass')}
                          className="flex-1 bg-emerald-600 text-white rounded-lg py-1.5 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                          {verifyBusy === l._id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null} Pass
                        </button>
                        <button onClick={() => { setReasonFor(l._id); setReasonText('') }}
                          className="flex-1 bg-red-600 text-white rounded-lg py-1.5 text-sm hover:bg-red-700">Fail</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {toReview.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold text-gray-500 mb-1.5">Incidents awaiting your review · {toReview.length}</div>
              <div className="space-y-2">
                {toReview.map(i => {
                  const act = latestAction(i)
                  return (
                    <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
                      <div className="flex items-center gap-2">
                        <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[i.type]}`}>{TYPE_LABEL[i.type].split(' ')[0]}</span>
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-sm">{i.location || TYPE_LABEL[i.type]}</div>
                          <div className="text-xs text-gray-400">{act?.byName || 'Worker'} · did {fmtDate(act?.at)}</div>
                        </div>
                      </div>
                      {act?.notes && <div className="text-sm text-gray-600 mt-1.5">{act.notes}</div>}
                      {reasonFor === i._id ? (
                        <div className="mt-2">
                          <textarea className="border border-amber-300 rounded-lg px-2.5 py-2 text-sm w-full" rows={2}
                            value={reasonText} onChange={e => setReasonText(e.target.value)} placeholder="What should be redone?" />
                          <div className="flex gap-2 mt-1.5">
                            <button onClick={clearReason} className="flex-1 border border-gray-200 rounded-lg py-1.5 text-sm">Cancel</button>
                            <button disabled={!reasonText.trim() || verifyBusy === i._id} onClick={() => decideIncident(i._id, 'rework')}
                              className="flex-1 bg-amber-500 text-white rounded-lg py-1.5 text-sm disabled:opacity-50">Send for rework</button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex gap-2 mt-2">
                          <button disabled={verifyBusy === i._id} onClick={() => decideIncident(i._id, 'approve')}
                            className="flex-1 bg-emerald-600 text-white rounded-lg py-1.5 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                            {verifyBusy === i._id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null} Approve
                          </button>
                          <button onClick={() => { setReasonFor(i._id); setReasonText('') }}
                            className="flex-1 bg-amber-500 text-white rounded-lg py-1.5 text-sm hover:bg-amber-600">Send back</button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {data.rework.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-600">Needs rework · {data.rework.length}</div>
          <div className="space-y-2">{data.rework.map(l => <ReworkCard key={l._id} l={l} />)}</div>
        </div>
      )}

      {incidents.assigned.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-sky-600">Assigned incidents · {incidents.assigned.length}</div>
          <div className="space-y-2">{incidents.assigned.map(i => <IncidentCard key={i._id} i={i} />)}</div>
        </div>
      )}

      <OverdueSection items={data.overdue} />
      <Section label="Due today" items={data.today} tone="text-gray-400" />

      {data.awaiting.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">Awaiting verification · {data.awaiting.length}</div>
          <div className="space-y-2">
            {data.awaiting.map(l => (
              <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 shrink-0">Sent</span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                  <div className="text-xs text-gray-400">
                    Recorded {fmtDate(l.performedAt)} · with {l.verifyNames?.length
                      ? l.verifyNames.join(' or ')
                      : l.verifyRole ? `the ${ROLE_SHORT(l.verifyRole)}` : ROLE_SHORT('')}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {incidents.reported.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">Incidents you reported · {incidents.reported.length}</div>
          <div className="space-y-2">
            {incidents.reported.map(i => {
              const meta = STATUS_META[i.status]
              const assignee = [...(i.assignedNames ?? []).filter(Boolean), ...(i.assignedRoles ?? []).map(r => `${r} (any)`)].join(', ')
              return (
                <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex items-center gap-2">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${meta.pill}`}>{meta.label}</span>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-sm truncate">{i.location || TYPE_LABEL[i.type]}</div>
                      <div className="text-xs text-gray-400">
                        Reported {fmtDate(i.reportedAt)}
                        {(i.status === 'assigned' || i.status === 'rework' || i.status === 'awaiting_review') && (
                          <> · {assignee ? `assigned to ${assignee}` : 'not yet assigned'}</>
                        )}
                      </div>
                    </div>
                  </div>
                  {i.status === 'dismissed' && i.dismissReason && (
                    <div className="text-[13px] text-gray-500 mt-1.5">“{i.dismissReason}”</div>
                  )}
                  {isMgr && (i.status === 'assigned' || i.status === 'rework') && (
                    <div className="flex gap-2 mt-2.5">
                      <button onClick={() => nudgeIncident(i._id)} disabled={nudging === i._id}
                        className="flex-1 border border-amber-300 text-amber-700 rounded-lg py-1.5 text-sm hover:bg-amber-50 disabled:opacity-50 flex items-center justify-center gap-1.5">
                        {nudging === i._id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                        {nudged.has(i._id) ? 'Nudged ✓' : 'Nudge'}
                      </button>
                      <button onClick={() => setReassigning(i)}
                        className="flex-1 border border-gray-200 rounded-lg py-1.5 text-sm hover:bg-gray-50">Reassign</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {active && (
        <LogEntryModal type={active.type} schedule={active}
          onClose={() => setActive(null)} onSaved={() => { setActive(null); load() }} />
      )}
      {reassigning && (
        <TriageModal incident={reassigning} assignees={assignees} canMoney={isMgr} reassign
          onClose={() => setReassigning(null)}
          onDone={() => { setReassigning(null); load() }} />
      )}
      {rework && (
        <LogEntryModal type={rework.type} schedule={rework.schedule} reworkOf={rework._id}
          title={`Redo — ${rework.target || TYPE_LABEL[rework.type]}`}
          onClose={() => setReworkItem(null)} onSaved={() => { setReworkItem(null); load() }} />
      )}
      {actioning && (
        <IncidentActionModal incident={actioning}
          onClose={() => setActioning(null)} onSaved={() => { setActioning(null); load() }} />
      )}
    </div>
  )
}
