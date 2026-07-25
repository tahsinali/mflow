import { useEffect, useState, useCallback } from 'react'
import { Check, CalendarClock, ChevronDown, ChevronUp, Wrench } from 'lucide-react'
import { apiGet, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LogEntryModal from './LogEntryModal'
import IncidentActionModal from '../incidents/IncidentActionModal'
import { STATUS_META } from '../incidents/types'
import type { Incident } from '../incidents/types'
import type { Schedule, LogEntry } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate, ROLE_SHORT } from './types'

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

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [d, inc] = await Promise.all([
        apiGet('/compliance/mine') as Promise<typeof data & { incidents?: unknown[] }>,
        apiGet('/incidents/mine') as Promise<{ assigned: Incident[]; reported: Incident[] }>,
      ])
      setData({ overdue: d.overdue, today: d.today, rework: d.rework, awaiting: d.awaiting })
      setIncidents({ assigned: inc.assigned, reported: inc.reported })
      setErr(null)
    } catch (e) {
      // Without this, a failed request rendered the same "all caught up" empty state as genuinely
      // having nothing due — silently hiding a real error from the floor.
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const isMgr = (user?.roles ?? []).some(r => ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'].includes(r))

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
        <Check className="w-4 h-4" /> Done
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

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">My Upkeep</h1>
      <p className="text-sm text-gray-500 mb-5">
        Everything assigned to you — recurring tasks and incidents. Record each as you do it; this is your record for the auditor.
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
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">Your reports · {incidents.reported.length}</div>
          <div className="space-y-2">
            {incidents.reported.map(i => {
              const meta = STATUS_META[i.status]
              return (
                <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex items-center gap-2">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${meta.pill}`}>{meta.label}</span>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-sm truncate">{i.location || TYPE_LABEL[i.type]}</div>
                      <div className="text-xs text-gray-400">Reported {fmtDate(i.reportedAt)}</div>
                    </div>
                  </div>
                  {i.status === 'dismissed' && i.dismissReason && (
                    <div className="text-[13px] text-gray-500 mt-1.5">“{i.dismissReason}”</div>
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
