import { useEffect, useState, useCallback } from 'react'
import { Check, CalendarClock, ChevronDown, ChevronUp } from 'lucide-react'
import { apiGet, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LogEntryModal from './LogEntryModal'
import type { Schedule, LogEntry, ComplianceType } from './types'
import { TYPE_PILL, TYPE_LABEL, VERIFY_LABEL, fmtDate, ROLE_SHORT } from './types'

// How many overdue cards stay expanded before the rest collapse behind a count.
const OVERDUE_PREVIEW = 3

// Personal due list — open to every role. A worker sees only the schedules assigned to them and
// only once actionable (due today, or overdue), and records completion (with optional photo) in
// one tap. Future-dated schedules are intentionally hidden — see the register for the full plan.
// `filterType` narrows the page to one activity type (Maintenance / Hygiene / Pest Control), which
// is how the drawer's per-type My Work links land; unset shows every type.
export default function MyCompliancePage({ filterType }: { filterType?: ComplianceType }) {
  const { user } = useAuth()
  const [data, setData] = useState<{
    overdue: Schedule[]; today: Schedule[]; rework: LogEntry[]; awaiting: LogEntry[]; incidents: LogEntry[]
  }>({ overdue: [], today: [], rework: [], awaiting: [], incidents: [] })
  const [rework, setRework] = useState<LogEntry | null>(null)
  const [active, setActive] = useState<Schedule | null>(null)
  const [showAllOverdue, setShowAllOverdue] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const d = await apiGet('/compliance/mine') as typeof data
      // A per-type link (Maintenance / Hygiene / Pest) shows only its own activity type; the
      // all-types view (filterType unset) shows everything, unchanged.
      setData(filterType
        ? {
            overdue: d.overdue.filter(s => s.type === filterType),
            today: d.today.filter(s => s.type === filterType),
            rework: d.rework.filter(l => l.type === filterType),
            awaiting: d.awaiting.filter(l => l.type === filterType),
            incidents: d.incidents.filter(l => l.type === filterType),
          }
        : d)
      setErr(null)
    } catch (e) {
      // Without this, a failed request rendered the same "all caught up" empty state as genuinely
      // having nothing due — silently hiding a real error from the floor.
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [filterType])
  useEffect(() => { load() }, [load])

  const isMgr = (user?.roles ?? []).some(r => ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'].includes(r))

  // Rework leads the page: it is the only thing here that is already late AND already judged.
  // Amber, with the reason inline — the worker must not have to open anything to learn what failed.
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
      <button onClick={() => setRework(l)}
        className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 shrink-0">
        Redo
      </button>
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

  const Section = ({ label, items, tone }: { label: string; items: Schedule[]; tone: string }) => (
    items.length === 0 ? null : (
      <div className="mb-6">
        <div className={`mb-2 text-xs font-semibold uppercase tracking-wide ${tone}`}>{label}</div>
        <div className="space-y-2">{items.map(s => <Card key={s._id} s={s} />)}</div>
      </div>
    )
  )

  // Overdue work never expires, so on a bad week it out-numbers today's list and buries it. Collapse
  // it behind a count once it gets long: today's work leads, the backlog stays one tap away. Never
  // dropped — an unrecorded compliance activity has to stay reachable for the auditor.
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
    && data.rework.length === 0 && data.awaiting.length === 0 && data.incidents.length === 0

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">
        {filterType ? { maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest Control' }[filterType] : 'My Compliance'}
      </h1>
      <p className="text-sm text-gray-500 mb-5">
        Activities assigned to you. Record each as you do it — this is your record for the auditor.
        {!isMgr && <span className="text-indigo-600"> Snap a photo when it helps show the work.</span>}
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}
      {empty && (
        <div className="text-center py-16 text-gray-400">
          <CalendarClock className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing due today. You're all caught up.</div>
        </div>
      )}

      {data.rework.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-600">
            Needs rework · {data.rework.length}
          </div>
          <div className="space-y-2">{data.rework.map(l => <ReworkCard key={l._id} l={l} />)}</div>
        </div>
      )}

      <OverdueSection items={data.overdue} />
      <Section label="Due today" items={data.today} tone="text-gray-400" />

      {data.awaiting.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
            Awaiting verification · {data.awaiting.length}
          </div>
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

      {data.incidents.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
            Your reports · {data.incidents.length}
          </div>
          {/* Incidents never produce rework — a fail here means "reviewed, no action needed from
              you", not "redo it" (see backend myReworkItems). This is the only place a failed
              incident's outcome is visible to the reporter, so it must never just vanish. */}
          <div className="space-y-2">
            {data.incidents.map(l => (
              <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
                <div className="flex items-center gap-3">
                  <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${
                    l.verifyState === 'failed' ? 'bg-red-100 text-red-700'
                      : l.verifyState === 'awaiting' ? 'bg-amber-100 text-amber-700'
                        : 'bg-emerald-100 text-emerald-700'}`}>
                    {l.verifyState ? VERIFY_LABEL[l.verifyState] : 'Reported'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                    <div className="text-xs text-gray-400">Reported {fmtDate(l.performedAt)}</div>
                  </div>
                </div>
                {l.verifyState === 'failed' && l.failReason && (
                  <div className="text-[13px] text-gray-500 mt-1.5">“{l.failReason}”</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {active && (
        <LogEntryModal type={active.type} schedule={active}
          onClose={() => setActive(null)}
          onSaved={() => { setActive(null); load() }} />
      )}

      {rework && (
        <LogEntryModal type={rework.type} schedule={rework.schedule} reworkOf={rework._id}
          title={`Redo — ${rework.target || TYPE_LABEL[rework.type]}`}
          onClose={() => setRework(null)}
          onSaved={() => { setRework(null); load() }} />
      )}
    </div>
  )
}
