import { useEffect, useState, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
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
  repeat_fail: 'bg-bad-soft text-bad', failed: 'bg-bad-soft text-bad',
  awaiting: 'bg-warn-soft text-warn',
}
const STATE_LABEL: Record<string, string> = {
  repeat_fail: 'Failed twice+', failed: 'Failed', awaiting: 'Awaiting verify',
}
const TYPE_LABEL: Record<string, string> = { maintenance: 'Maintenance', hygiene: 'Hygiene', pest: 'Pest', general: 'General' }
const age = (h: number) => (h < 48 ? `${h}h` : `${Math.round(h / 24)}d`)
const overdueLabel = (d: number) => (d === 1 ? '1 day' : `${d} days`)

export default function ComplianceDashboardPage() {
  const [days, setDays] = useState(7)
  const [data, setData] = useState<DashData | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [showOverdue, setShowOverdue] = useState(false)
  const [showAwaiting, setShowAwaiting] = useState(false)
  const [showFailed, setShowFailed] = useState(false)

  // Generation counter, not just a boolean flag: switching windows twice quickly must let only the
  // LAST request's result apply, even if an earlier request's response arrives after it.
  const requestId = useRef(0)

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
  const awaitingRows = data?.attention.filter(r => r.state === 'awaiting') ?? []
  const failedRows = data?.attention.filter(r => r.state === 'failed' || r.state === 'repeat_fail') ?? []

  return (
    <div className="max-w-5xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Compliance</h1>
      <p className="text-sm text-ink-soft mb-4">Completion, sign-off and incidents across the window.</p>

      <div className="flex flex-wrap gap-1.5 mb-5">
        {WINDOWS.map(w => (
          <button key={w.d} onClick={() => setDays(w.d)}
            className={`text-[12.5px] px-3 py-1.5 rounded-full border ${
              days === w.d ? 'bg-ink text-canvas border-ink' : 'bg-surface border-line text-ink-soft'}`}>
            {w.label}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-ink-faint">Loading…</div>}

      {!loading && err && (
        <div className="text-sm text-ink-soft bg-surface border border-line rounded-lg p-4">{err}</div>
      )}

      {!loading && !err && s && data && (
        <>
          <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(168px,1fr))' }}>
            {/* Completed and Not done are two separate facts, not a single percentage: one is a
                windowed count of work recorded, the other a point-in-time count of overdue
                schedules. A ratio of the two would flatter a longer look-back — see the service. */}
            <div className="bg-surface border border-good rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Completed</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-good">{s.doneCount}</div>
              <div className="text-xs text-ink-faint">recorded in this window</div>
            </div>

            {/* Not done and Failed stay SEPARATE: one person skipped the work, the other did it
                badly. Those are different conversations. Tile is a button — it opens the list of who
                owes what, the thing that used to be an un-drillable number. */}
            <button onClick={() => { setShowOverdue(v => !v) }}
              className={`text-left bg-surface border rounded-lg p-3.5 transition ${
                showOverdue ? 'border-bad ring-1 ring-bad' : 'border-bad hover:bg-bad-soft'}`}>
              <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Not done</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-bad">{overdueCount}</div>
              <div className="text-xs text-bad font-medium">{showOverdue ? 'Hide list ▲' : 'Overdue — view list ▼'}</div>
            </button>

            <button onClick={() => setShowAwaiting(v => !v)}
              className={`text-left bg-surface border rounded-lg p-3.5 transition ${
                showAwaiting ? 'border-warn ring-1 ring-warn' : 'border-warn hover:bg-warn-soft'}`}>
              <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Awaiting verification</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-warn">{s.awaiting}</div>
              <div className="text-xs text-warn font-medium">
                {showAwaiting ? 'Hide list ▲' : `${s.awaitingStale} over 24h old — view list ▼`}
              </div>
            </button>

            <button onClick={() => setShowFailed(v => !v)}
              className={`text-left bg-surface border rounded-lg p-3.5 transition ${
                showFailed ? 'border-bad ring-1 ring-bad' : 'border-bad hover:bg-bad-soft'}`}>
              <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Failed → rework</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-bad">{s.failed}</div>
              <div className="text-xs text-bad font-medium">
                {showFailed ? 'Hide list ▲' : `${s.repeatFailed} failed twice+ — view list ▼`}
              </div>
            </button>

            {/* Incidents already has a real destination — the manager register at /incidents, with
                triage/reassign/nudge actions. Link there rather than building a third, read-only
                copy of the same list inline on this page. */}
            <Link to="/incidents" className="bg-surface border border-line rounded-lg p-3.5 hover:bg-surface-alt transition block">
              <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Incidents</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">{s.incidents.total}</div>
              <div className="text-xs text-ink-faint">
                {s.incidents.byType.maintenance} repair · {s.incidents.byType.hygiene} spill · {s.incidents.byType.pest} pest
              </div>
            </Link>
          </div>

          {showOverdue && <OverdueTable rows={data.overdue} />}
          {showAwaiting && <AttentionTable title="Awaiting verification" rows={awaitingRows} />}
          {showFailed && <AttentionTable title="Failed → rework" rows={failedRows} />}

          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-line-soft flex items-center">
              <h3 className="text-sm font-semibold">By person</h3>
              <span className="ml-auto text-xs text-ink-faint">Within the window</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 600 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-ink-faint">
                    <th className="text-left px-4 py-2.5 font-semibold">Person</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Recorded</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Done</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Awaiting</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.people.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-6 text-center text-ink-faint text-sm">Nothing recorded.</td></tr>
                  )}
                  {data.people.map(p => (
                    <tr key={p.uid} className="border-t border-line-soft">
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
  if (state === 'done') return <span className="text-xs text-good">Extended +3d</span>
  return (
    <button
      onClick={async () => {
        setState('busy')
        try { await onExtend(); setState('done') } catch { setState('error') }
      }}
      disabled={state === 'busy'}
      className="text-xs text-accent hover:underline disabled:opacity-50"
    >
      {state === 'busy' ? 'Extending…' : state === 'error' ? "Can't extend — not your item" : 'Extend +3d'}
    </button>
  )
}

// The list behind the "Not done" tile — one row per person who owes a specific overdue check. This
// is the answer to "23 overdue, but what and whose?". A verifier can grant a one-time 3-day grace
// extension directly from here — see services/complianceExpiry.ts for the mechanic.
function OverdueTable({ rows }: { rows: OverdueRow[] }) {
  return (
    <div className="bg-surface border border-bad rounded-xl overflow-hidden mb-4">
      <div className="px-4 py-3 border-b border-bad flex items-center bg-bad-soft/50">
        <h3 className="text-sm font-semibold text-bad">Overdue — not done</h3>
        <span className="ml-auto text-xs text-ink-faint">Most overdue first</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13.5px]" style={{ minWidth: 560 }}>
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-ink-faint">
              <th className="text-left px-4 py-2.5 font-semibold">Check</th>
              <th className="text-left px-4 py-2.5 font-semibold">Who owes it</th>
              <th className="text-left px-4 py-2.5 font-semibold">Type</th>
              <th className="text-left px-4 py-2.5 font-semibold">Overdue by</th>
              <th className="text-left px-4 py-2.5 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-ink-faint text-sm">Nothing overdue. 🎉</td></tr>
            )}
            {rows.map((r, i) => (
              <tr key={`${r.scheduleId}-${r.who}-${i}`} className="border-t border-line-soft">
                <td className="px-4 py-2.5">{r.label}</td>
                <td className="px-4 py-2.5 text-ink-soft">{r.who}</td>
                <td className="px-4 py-2.5 text-ink-soft">{TYPE_LABEL[r.type] || r.type}</td>
                <td className="px-4 py-2.5 tabular-nums">
                  <span className={r.overdueDays >= 3 ? 'text-bad font-semibold' : 'text-ink-soft'}>{overdueLabel(r.overdueDays)}</span>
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

// The list behind the "Awaiting verification" / "Failed → rework" tiles — same drill-down pattern
// as OverdueTable, just scoped to one state at a time instead of a combined view. Each row EXPANDS
// to the recorded detail (why it failed, notes, checklist, photos) — the count/pill alone told a
// manager nothing to act on.
function AttentionTable({ title, rows }: { title: string; rows: AttentionRow[] }) {
  const [openId, setOpenId] = useState<string | null>(null)

  return (
    <div className="bg-surface border border-line rounded-xl overflow-hidden mb-4">
      <div className="px-4 py-3 border-b border-line-soft flex items-center">
        <h3 className="text-sm font-semibold">{title}</h3>
        <span className="ml-auto text-xs text-ink-faint">Oldest first · click a row for detail</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13.5px]" style={{ minWidth: 560 }}>
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-ink-faint">
              <th className="text-left px-4 py-2.5 font-semibold">Item</th>
              <th className="text-left px-4 py-2.5 font-semibold">Who</th>
              <th className="text-left px-4 py-2.5 font-semibold">State</th>
              <th className="text-left px-4 py-2.5 font-semibold">Age</th>
              <th className="text-left px-4 py-2.5 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-ink-faint text-sm">Nothing outstanding.</td></tr>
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
        className={`border-t border-line-soft ${clickable ? 'cursor-pointer hover:bg-surface-alt' : ''} ${isOpen ? 'bg-surface-alt' : ''}`}>
        <td className="px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            {clickable && <span className="text-ink-faint text-[11px]">{isOpen ? '▾' : '▸'}</span>}
            <div>
              <div>{row.label}</div>
              {row.reason && <div className="text-xs text-bad mt-0.5">{row.reason}</div>}
            </div>
          </div>
        </td>
        <td className="px-4 py-2.5 text-ink-soft">{row.who}</td>
        <td className="px-4 py-2.5">
          <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATE_PILL[row.state]}`}>{STATE_LABEL[row.state]}</span>
        </td>
        <td className="px-4 py-2.5 tabular-nums text-ink-soft">{age(row.ageHours)}</td>
        <td className="px-4 py-2.5" onClick={e => e.stopPropagation()}>
          {(row.state === 'failed' || row.state === 'repeat_fail') && row.logId && (
            <ExtendButton onExtend={() => apiPost('/compliance/extend', { logId: row.logId })} />
          )}
        </td>
      </tr>
      {isOpen && row.logId && (
        <tr className="bg-surface-alt border-t border-line-soft">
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

  if (loading) return <div className="text-xs text-ink-faint py-2">Loading detail…</div>
  if (err) return <div className="text-xs text-ink-soft py-2">{err}</div>
  if (!detail) return null

  const detailEntries = Object.entries(detail.details || {}).filter(([, v]) => v != null && v !== '')

  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-[13px] space-y-2.5">
      {detail.failReason && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-bad font-semibold">Why it failed</div>
          <div className="text-bad">{detail.failReason}</div>
        </div>
      )}
      {detail.notes && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Notes</div>
          <div className="text-ink-soft whitespace-pre-wrap">{detail.notes}</div>
        </div>
      )}
      {!!detail.checklist?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Checklist</div>
          <ul className="mt-0.5">
            {detail.checklist.map((c, i) => (
              <li key={i} className={c.checked ? 'text-ink-soft' : 'text-ink-faint'}>
                {c.checked ? '☑' : '☐'} {c.label}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!detail.answers?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Questions</div>
          <ul className="mt-0.5">
            {detail.answers.map((a, i) => (
              <li key={i} className="text-ink-soft">
                {a.label}: <span className={a.answer === 'no' ? 'text-bad font-medium' : 'text-ink-soft'}>{a.answer || '—'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {detailEntries.length > 0 && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">Details</div>
          <ul className="mt-0.5 text-ink-soft">
            {detailEntries.map(([k, v]) => <li key={k}><span className="text-ink-soft">{k}:</span> {String(v)}</li>)}
          </ul>
        </div>
      )}
      {!!detail.photos?.length && (
        <div>
          <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold mb-1">Photos</div>
          <div className="flex flex-wrap gap-2">
            {detail.photos.map((p, i) => (
              <a key={i} href={p.url} target="_blank" rel="noreferrer">
                <img src={p.url} alt="" className="h-16 w-16 object-cover rounded border border-line" />
              </a>
            ))}
          </div>
        </div>
      )}
      {!detail.failReason && !detail.notes && !detail.checklist?.length && !detail.answers?.length && !detailEntries.length && !detail.photos?.length && (
        <div className="text-ink-faint text-xs">No extra detail was recorded on this entry.</div>
      )}
    </div>
  )
}
