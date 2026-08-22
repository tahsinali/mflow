import { useEffect, useState, useCallback, useRef } from 'react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'

interface Summary {
  doneCount: number
  notDone: number; awaiting: number; awaitingStale: number
  failed: number; repeatFailed: number
  incidents: { total: number; byType: Record<string, number> }
}
interface AttentionRow { logId?: string; label: string; who: string; state: string; ageHours: number; reason?: string }
interface OverdueRow { scheduleId: string; uid: string; dueAt: string; label: string; type: string; who: string; frequency: string; overdueDays: number }
interface PersonRow { uid: string; name: string; assigned: number; done: number; failed: number; awaiting: number }
interface DashData { summary: Summary; attention: AttentionRow[]; overdue: OverdueRow[]; people: PersonRow[] }

type TaskStatus = 'done' | 'sent_back' | 'missed' | 'awaiting_verify' | 'overdue' | 'due_today' | 'upcoming'
interface TaskRow { scheduleId?: string; logId?: string; label: string; type: string; who: string; dueAt: string; status: TaskStatus; note?: string }
type TaskWindow = 'today' | 'tomorrow' | 'next7' | 'last7'

interface LogDetail {
  _id: string; type: string; target?: string; performedByName?: string; performedAt?: string
  notes?: string; failReason?: string; verifyState?: string
  checklist?: { label: string; checked: boolean }[]
  answers?: { label: string; answer: string }[]
  photos?: { url: string }[]
  details?: Record<string, unknown>
}

const WINDOWS = [{ d: 1, label: 'Today' }, { d: 7, label: 'Last 7 days' }, { d: 30, label: 'Last 30 days' }]
const STATE_PILL: Record<string, string> = {
  repeat_fail: 'bg-red-100 text-red-700', failed: 'bg-red-100 text-red-700',
  awaiting: 'bg-amber-100 text-amber-700',
}
const STATE_LABEL: Record<string, string> = {
  repeat_fail: 'Failed twice+', failed: 'Failed', awaiting: 'Awaiting verify',
}
const TYPE_LABEL: Record<string, string> = { maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest', general: 'General' }
const TASK_WINDOWS: { key: TaskWindow; label: string }[] = [
  { key: 'today', label: 'Today' }, { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'next7', label: 'Next 7 days' }, { key: 'last7', label: 'Last 7 days' },
]
const TASK_STATUS_PILL: Record<TaskStatus, string> = {
  done: 'bg-emerald-100 text-emerald-700', sent_back: 'bg-red-100 text-red-700', missed: 'bg-red-100 text-red-700',
  awaiting_verify: 'bg-amber-100 text-amber-700', overdue: 'bg-red-100 text-red-700',
  due_today: 'bg-amber-100 text-amber-700', upcoming: 'bg-gray-100 text-gray-500',
}
const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  done: 'Done', sent_back: 'Sent back', missed: 'Missed', awaiting_verify: 'Awaiting verify', overdue: 'Overdue',
  due_today: 'Due today', upcoming: 'Upcoming',
}
const age = (h: number) => (h < 48 ? `${h}h` : `${Math.round(h / 24)}d`)
const overdueLabel = (d: number) => (d === 1 ? '1 day' : `${d} days`)

export default function ComplianceDashboardPage() {
  const [days, setDays] = useState(7)
  const [data, setData] = useState<DashData | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [showOverdue, setShowOverdue] = useState(false)

  // Generation counter, not just a boolean flag: switching windows twice quickly must let only the
  // LAST request's result apply, even if an earlier request's response arrives after it.
  const requestId = useRef(0)
  const attentionRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    const id = ++requestId.current
    setLoading(true)
    setErr(null)
    try {
      const result = await apiGet<DashData>(`/compliance/dashboard?days=${days}`)
      if (id !== requestId.current) return // a newer window was selected before this resolved
      setData(result)
    } catch (e) {
      if (id !== requestId.current) return
      setErr(apiErrorMessage(e))
    } finally {
      if (id === requestId.current) setLoading(false)
    }
  }, [days])
  useEffect(() => { load() }, [load])

  const s = data?.summary
  // The honest overdue figure is the length of the per-person list (summary.notDone is the cheaper
  // schedule-level number, which over-counts fan-out schedules — see the service).
  const overdueCount = data?.overdue.length ?? 0
  const scrollToAttention = () => attentionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  return (
    <div className="max-w-5xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Compliance</h1>
      <p className="text-sm text-gray-500 mb-4">Completion, sign-off and incidents across the window.</p>

      <div className="flex flex-wrap gap-1.5 mb-5">
        {WINDOWS.map(w => (
          <button key={w.d} onClick={() => setDays(w.d)}
            className={`text-[12.5px] px-3 py-1.5 rounded-full border ${
              days === w.d ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
            {w.label}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}

      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}

      {!loading && !err && s && data && (
        <>
          <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(168px,1fr))' }}>
            {/* Completed and Not done are two separate facts, not a single percentage: one is a
                windowed count of work recorded, the other a point-in-time count of overdue
                schedules. A ratio of the two would flatter a longer look-back — see the service. */}
            <div className="bg-white border border-emerald-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Completed</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-emerald-600">{s.doneCount}</div>
              <div className="text-xs text-gray-400">recorded in this window</div>
            </div>

            {/* Not done and Failed stay SEPARATE: one person skipped the work, the other did it
                badly. Those are different conversations. Tile is a button — it opens the list of who
                owes what, the thing that used to be an un-drillable number. */}
            <button onClick={() => { setShowOverdue(v => !v) }}
              className={`text-left bg-white border rounded-lg p-3.5 transition ${
                showOverdue ? 'border-red-600 ring-1 ring-red-200' : 'border-red-500 hover:bg-red-50'}`}>
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Not done</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{overdueCount}</div>
              <div className="text-xs text-red-500 font-medium">{showOverdue ? 'Hide list ▲' : 'Overdue — view list ▼'}</div>
            </button>

            <button onClick={scrollToAttention}
              className="text-left bg-white border border-amber-500 rounded-lg p-3.5 hover:bg-amber-50 transition">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Awaiting verification</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-amber-600">{s.awaiting}</div>
              <div className="text-xs text-gray-400">{s.awaitingStale} over 24h old</div>
            </button>

            <button onClick={scrollToAttention}
              className="text-left bg-white border border-red-500 rounded-lg p-3.5 hover:bg-red-50 transition">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Failed → rework</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{s.failed}</div>
              <div className="text-xs text-gray-400">{s.repeatFailed} failed twice+</div>
            </button>

            <div className="bg-white border border-gray-200 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Incidents</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">{s.incidents.total}</div>
              <div className="text-xs text-gray-400">
                {s.incidents.byType.maintenance} repair · {s.incidents.byType.hygiene} spill · {s.incidents.byType.pest} pest
              </div>
            </div>
          </div>

          <TaskListSection />

          {showOverdue && <OverdueTable rows={data.overdue} />}

          <div ref={attentionRef}>
            <AttentionTable rows={data.attention} />
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center">
              <h3 className="text-sm font-semibold">By person</h3>
              <span className="ml-auto text-xs text-gray-400">Within the window</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 600 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="text-left px-4 py-2.5 font-semibold">Person</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Recorded</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Done</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Awaiting</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.people.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing recorded.</td></tr>
                  )}
                  {data.people.map(p => (
                    <tr key={p.uid} className="border-t border-gray-100">
                      <td className="px-4 py-2.5">{p.name}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.assigned}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.done}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.awaiting}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.failed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// One-time 3-day grace extension. Fails silently into a per-row error rather than a page-level one
// — this button only works for whoever is the resolved verifier of THIS item, so a 403 from a
// manager who isn't that item's verifier is an expected, per-row outcome, not a page failure.
function ExtendButton({ onExtend }: { onExtend: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle')
  if (state === 'done') return <span className="text-xs text-emerald-600">Extended +3d</span>
  return (
    <button
      onClick={async () => {
        setState('busy')
        try { await onExtend(); setState('done') } catch { setState('error') }
      }}
      disabled={state === 'busy'}
      className="text-xs text-indigo-600 hover:underline disabled:opacity-50"
    >
      {state === 'busy' ? 'Extending…' : state === 'error' ? "Can't extend — not your item" : 'Extend +3d'}
    </button>
  )
}

// "What's due / what happened" — a real task register a manager can slice by date window, not just
// aggregate tiles. Today/Tomorrow/Next 7 days are forward-looking (overdue vs upcoming); Last 7 days
// is a look-back at what was actually recorded (done/sent back/missed/awaiting).
function TaskListSection() {
  const [win, setWin] = useState<TaskWindow>('today')
  const [rows, setRows] = useState<TaskRow[] | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setRows(null); setErr(null)
    apiGet<{ tasks: TaskRow[] }>(`/compliance/tasks?window=${win}`)
      .then(r => { if (live) setRows(r.tasks) })
      .catch(e => { if (live) setErr(apiErrorMessage(e)) })
    return () => { live = false }
  }, [win])

  const fmtDue = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden mb-4">
      <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">Task list</h3>
        <div className="ml-auto flex gap-1">
          {TASK_WINDOWS.map(w => (
            <button key={w.key} onClick={() => setWin(w.key)}
              className={`text-[12px] px-2.5 py-1 rounded-full border ${
                win === w.key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
              {w.label}
            </button>
          ))}
        </div>
      </div>
      {rows === null && !err && <div className="px-4 py-6 text-sm text-gray-400">Loading…</div>}
      {err && <div className="px-4 py-6 text-sm text-gray-500">{err}</div>}
      {rows && (
        <div className="overflow-x-auto">
          <table className="w-full text-[13.5px]" style={{ minWidth: 560 }}>
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                <th className="text-left px-4 py-2.5 font-semibold">Task</th>
                <th className="text-left px-4 py-2.5 font-semibold">Who</th>
                <th className="text-left px-4 py-2.5 font-semibold">Type</th>
                <th className="text-left px-4 py-2.5 font-semibold">Due</th>
                <th className="text-left px-4 py-2.5 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing in this window.</td></tr>
              )}
              {rows.map((r, i) => (
                <tr key={`${r.scheduleId || r.logId}-${i}`} className="border-t border-gray-100">
                  <td className="px-4 py-2.5">
                    <div>{r.label}</div>
                    {r.note && <div className="text-xs text-red-500 mt-0.5">{r.note}</div>}
                  </td>
                  <td className="px-4 py-2.5 text-gray-600">{r.who}</td>
                  <td className="px-4 py-2.5 text-gray-500">{TYPE_LABEL[r.type] || r.type}</td>
                  <td className="px-4 py-2.5 tabular-nums text-gray-500">{fmtDue(r.dueAt)}</td>
                  <td className="px-4 py-2.5">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full ${TASK_STATUS_PILL[r.status]}`}>{TASK_STATUS_LABEL[r.status]}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// The list behind the "Not done" tile — one row per person who owes a specific overdue check. This
// is the answer to "23 overdue, but what and whose?". A verifier can grant a one-time 3-day grace
// extension directly from here — see services/complianceExpiry.ts for the mechanic.
function OverdueTable({ rows }: { rows: OverdueRow[] }) {
  return (
    <div className="bg-white border border-red-200 rounded-xl overflow-hidden mb-4">
      <div className="px-4 py-3 border-b border-red-100 flex items-center bg-red-50/50">
        <h3 className="text-sm font-semibold text-red-700">Overdue — not done</h3>
        <span className="ml-auto text-xs text-gray-400">Most overdue first</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13.5px]" style={{ minWidth: 560 }}>
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-gray-400">
              <th className="text-left px-4 py-2.5 font-semibold">Check</th>
              <th className="text-left px-4 py-2.5 font-semibold">Who owes it</th>
              <th className="text-left px-4 py-2.5 font-semibold">Type</th>
              <th className="text-left px-4 py-2.5 font-semibold">Overdue by</th>
              <th className="text-left px-4 py-2.5 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing overdue. 🎉</td></tr>
            )}
            {rows.map((r, i) => (
              <tr key={`${r.scheduleId}-${r.who}-${i}`} className="border-t border-gray-100">
                <td className="px-4 py-2.5">{r.label}</td>
                <td className="px-4 py-2.5 text-gray-600">{r.who}</td>
                <td className="px-4 py-2.5 text-gray-500">{TYPE_LABEL[r.type] || r.type}</td>
                <td className="px-4 py-2.5 tabular-nums">
                  <span className={r.overdueDays >= 3 ? 'text-red-600 font-semibold' : 'text-gray-600'}>{overdueLabel(r.overdueDays)}</span>
                </td>
                <td className="px-4 py-2.5">
                  {r.uid && (
                    <ExtendButton onExtend={() => apiPost('/compliance/extend', { scheduleId: r.scheduleId, uid: r.uid, dueAt: r.dueAt })} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// "Needs your attention": failed + awaiting logs. Each row EXPANDS to the recorded detail (why it
// failed, notes, checklist, photos) — the count/pill alone told a manager nothing to act on.
function AttentionTable({ rows }: { rows: AttentionRow[] }) {
  const [openId, setOpenId] = useState<string | null>(null)

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden mb-4">
      <div className="px-4 py-3 border-b border-gray-100 flex items-center">
        <h3 className="text-sm font-semibold">Needs your attention</h3>
        <span className="ml-auto text-xs text-gray-400">Oldest first · click a row for detail</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13.5px]" style={{ minWidth: 560 }}>
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-gray-400">
              <th className="text-left px-4 py-2.5 font-semibold">Item</th>
              <th className="text-left px-4 py-2.5 font-semibold">Who</th>
              <th className="text-left px-4 py-2.5 font-semibold">State</th>
              <th className="text-left px-4 py-2.5 font-semibold">Age</th>
              <th className="text-left px-4 py-2.5 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing outstanding.</td></tr>
            )}
            {rows.map((r, i) => {
              const isOpen = !!r.logId && openId === r.logId
              return (
                <ExpandableRow key={r.logId || i} row={r} isOpen={isOpen}
                  onToggle={() => r.logId && setOpenId(isOpen ? null : r.logId)} />
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ExpandableRow({ row, isOpen, onToggle }: { row: AttentionRow; isOpen: boolean; onToggle: () => void }) {
  const clickable = !!row.logId
  return (
    <>
      <tr onClick={clickable ? onToggle : undefined}
        className={`border-t border-gray-100 ${clickable ? 'cursor-pointer hover:bg-gray-50' : ''} ${isOpen ? 'bg-gray-50' : ''}`}>
        <td className="px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            {clickable && <span className="text-gray-400 text-[11px]">{isOpen ? '▾' : '▸'}</span>}
            <div>
              <div>{row.label}</div>
              {row.reason && <div className="text-xs text-red-500 mt-0.5">{row.reason}</div>}
            </div>
          </div>
        </td>
        <td className="px-4 py-2.5 text-gray-500">{row.who}</td>
        <td className="px-4 py-2.5">
          <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATE_PILL[row.state]}`}>{STATE_LABEL[row.state]}</span>
        </td>
        <td className="px-4 py-2.5 tabular-nums text-gray-500">{age(row.ageHours)}</td>
        <td className="px-4 py-2.5" onClick={e => e.stopPropagation()}>
          {(row.state === 'failed' || row.state === 'repeat_fail') && row.logId && (
            <ExtendButton onExtend={() => apiPost('/compliance/extend', { logId: row.logId })} />
          )}
        </td>
      </tr>
      {isOpen && row.logId && (
        <tr className="bg-gray-50 border-t border-gray-100">
          <td colSpan={5} className="px-4 pb-4 pt-1"><LogDetailPanel logId={row.logId} /></td>
        </tr>
      )}
    </>
  )
}

function LogDetailPanel({ logId }: { logId: string }) {
  const [detail, setDetail] = useState<LogDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setLoading(true); setErr(null)
    apiGet<{ log: LogDetail }>(`/compliance/logs/${logId}`)
      .then(r => { if (live) setDetail(r.log) })
      .catch(e => { if (live) setErr(apiErrorMessage(e)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [logId])

  if (loading) return <div className="text-xs text-gray-400 py-2">Loading detail…</div>
  if (err) return <div className="text-xs text-gray-500 py-2">{err}</div>
  if (!detail) return null

  const detailEntries = Object.entries(detail.details || {}).filter(([, v]) => v != null && v !== '')

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-3 text-[13px] space-y-2.5">
      {detail.failReason && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-red-400 font-semibold">Why it failed</div>
          <div className="text-red-700">{detail.failReason}</div>
        </div>
      )}
      {detail.notes && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Notes</div>
          <div className="text-gray-700 whitespace-pre-wrap">{detail.notes}</div>
        </div>
      )}
      {!!detail.checklist?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Checklist</div>
          <ul className="mt-0.5">
            {detail.checklist.map((c, i) => (
              <li key={i} className={c.checked ? 'text-gray-700' : 'text-gray-400'}>
                {c.checked ? '☑' : '☐'} {c.label}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!detail.answers?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Questions</div>
          <ul className="mt-0.5">
            {detail.answers.map((a, i) => (
              <li key={i} className="text-gray-700">
                {a.label}: <span className={a.answer === 'no' ? 'text-red-600 font-medium' : 'text-gray-600'}>{a.answer || '—'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {detailEntries.length > 0 && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Details</div>
          <ul className="mt-0.5 text-gray-700">
            {detailEntries.map(([k, v]) => <li key={k}><span className="text-gray-500">{k}:</span> {String(v)}</li>)}
          </ul>
        </div>
      )}
      {!!detail.photos?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold mb-1">Photos</div>
          <div className="flex flex-wrap gap-2">
            {detail.photos.map((p, i) => (
              <a key={i} href={p.url} target="_blank" rel="noreferrer">
                <img src={p.url} alt="" className="h-16 w-16 object-cover rounded border border-gray-200" />
              </a>
            ))}
          </div>
        </div>
      )}
      {!detail.failReason && !detail.notes && !detail.checklist?.length && !detail.answers?.length && !detailEntries.length && !detail.photos?.length && (
        <div className="text-gray-400 text-xs">No extra detail was recorded on this entry.</div>
      )}
    </div>
  )
}
