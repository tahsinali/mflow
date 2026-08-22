import { useEffect, useState, useCallback } from 'react'
import { Hammer, Loader2, ChevronDown, ChevronUp } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage, apiErrorCode } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { TYPE_PILL, TYPE_LABEL, fmtDate, rupees, ASSIGNABLE_ROLES, ROLE_LABEL } from '../compliance/types'
import MaterialsEditor from './MaterialsEditor'
import { STATUS_META, URGENCY_LABEL, latestAction } from './types'
import type { Incident, IncidentMaterial } from './types'

export interface Assignee { uid: string; displayName: string; roles: string[] }

const TABS: { key: string; label: string }[] = [
  { key: 'reported', label: 'To triage' },
  { key: 'open', label: 'Open' },
  { key: 'all', label: 'All' },
]

// Manager view of unplanned work: triage reports into assigned action (or dismiss), then track each
// through do → review → done. ₹ (repair cost) is plant_manager-only; the server strips it for others.
export default function IncidentsPage() {
  const { user } = useAuth()
  const canMoney = (user?.roles ?? []).includes('plant_manager')
  const [tab, setTab] = useState('reported')
  const [items, setItems] = useState<Incident[]>([])
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [triaging, setTriaging] = useState<Incident | null>(null)
  const [reassigning, setReassigning] = useState<Incident | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [nudging, setNudging] = useState<string | null>(null)
  const [nudged, setNudged] = useState<Set<string>>(new Set())

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const q = tab === 'all' ? '' : `?status=${tab}`
      setItems((await apiGet<{ incidents: Incident[] }>(`/incidents${q}`)).incidents)
      setErr(null)
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [tab])
  useEffect(() => { load() }, [load])
  useEffect(() => { apiGet<{ assignees: Assignee[] }>('/compliance/assignees').then(r => setAssignees(r.assignees)).catch(() => {}) }, [])

  const nudge = async (id: string) => {
    setNudging(id)
    try { await apiPost(`/incidents/${id}/nudge`); setNudged(prev => new Set(prev).add(id)) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setNudging(null) }
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Incidents</h1>
      <p className="text-sm text-gray-500 mb-4">
        Reported problems and reactive repairs. Triage a report into assigned work, or dismiss it.
      </p>

      <div className="flex gap-1.5 mb-4">
        {TABS.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${
              tab === t.key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>}
      {!loading && !err && items.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <Hammer className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing here.</div>
        </div>
      )}

      <div className="space-y-2">
        {items.map(i => {
          const meta = STATUS_META[i.status]
          const act = latestAction(i)
          const open = expanded === i._id
          return (
            <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
              <div className="flex items-center gap-2">
                <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[i.type]}`}>{TYPE_LABEL[i.type].split(' ')[0]}</span>
                <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${meta.pill}`}>{meta.label}</span>
                {i.urgency === 'stop_work' && <span className="text-[11px] px-2 py-0.5 rounded-full bg-red-600 text-white shrink-0">STOP</span>}
                <div className="min-w-0 flex-1 text-right text-xs text-gray-400">{fmtDate(i.reportedAt)}</div>
              </div>
              <div className="font-medium text-sm mt-1">{i.location || TYPE_LABEL[i.type]}</div>
              <div className="text-xs text-gray-400">
                By {i.reportedByName || 'a worker'}
                {i.assignedNames?.length || i.assignedRoles?.length
                  ? ` · assigned to ${[...(i.assignedNames ?? []), ...(i.assignedRoles ?? []).map(ROLE_LABEL)].filter(Boolean).join(', ')}` : ''}
                {i.urgency && i.urgency !== 'stop_work' ? ` · ${URGENCY_LABEL[i.urgency]}` : ''}
              </div>
              {i.notes && <div className="text-sm text-gray-600 mt-1.5">{i.notes}</div>}

              {i.photos && i.photos.length > 0 && (
                <div className="flex gap-1.5 mt-2">
                  {i.photos.slice(0, 4).map((p, k) => (
                    <a key={k} href={p.url} target="_blank" rel="noreferrer" className="w-11 h-11 rounded border border-gray-200 overflow-hidden bg-gray-50">
                      <img src={p.url} alt="" className="w-full h-full object-cover" onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
                    </a>
                  ))}
                </div>
              )}

              {act && (
                <div className="mt-2 text-sm bg-gray-50 border border-gray-100 rounded-lg p-2">
                  <div className="text-xs text-gray-400">Action by {act.byName || 'worker'} · {fmtDate(act.at)}{(i.attempt ?? 1) > 1 ? ` · attempt ${i.attempt}` : ''}</div>
                  {act.notes && <div className="text-gray-600 mt-0.5">{act.notes}</div>}
                  {canMoney && act.cost ? <div className="text-gray-700 mt-0.5 tabular-nums">Cost {rupees(act.cost)} {i.expenseId ? '· expense created' : ''}</div> : null}
                  {act.materials && act.materials.length > 0 && (
                    <div className="text-xs text-gray-500 mt-1">
                      Used: {act.materials.map(m => `${m.item}${m.qty ? ` ×${m.qty}${m.unit ? ' ' + m.unit : ''}` : ''}`).join(', ')}
                    </div>
                  )}
                </div>
              )}

              {i.status === 'dismissed' && i.dismissReason && (
                <div className="text-[13px] text-gray-500 mt-1.5">Dismissed: “{i.dismissReason}”</div>
              )}
              {(i.status === 'rework' || i.status === 'rejected') && i.reviewReason && (
                <div className="text-[13px] text-amber-700 mt-1.5">“{i.reviewReason}”</div>
              )}

              {i.status === 'reported' && (
                <div className="flex gap-2 mt-3">
                  <button onClick={() => setTriaging(i)}
                    className="flex-1 bg-indigo-600 text-white rounded-lg py-2 text-sm hover:bg-indigo-700">Triage</button>
                </div>
              )}

              {/* Assigned but nothing recorded yet — the assignor's escalation options: nudge the
                  current owner, or hand it to someone else entirely. Gone once an action is recorded
                  (status moves to awaiting_review) — nothing left to nudge or reassign by then. */}
              {(i.status === 'assigned' || i.status === 'rework') && (
                <div className="flex gap-2 mt-3">
                  <button onClick={() => nudge(i._id)} disabled={nudging === i._id}
                    className="flex-1 border border-amber-300 text-amber-700 rounded-lg py-2 text-sm hover:bg-amber-50 disabled:opacity-50 flex items-center justify-center gap-1.5">
                    {nudging === i._id ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                    {nudged.has(i._id) ? 'Nudged ✓' : 'Nudge'}
                  </button>
                  <button onClick={() => setReassigning(i)}
                    className="flex-1 border border-gray-200 rounded-lg py-2 text-sm hover:bg-gray-50">Reassign</button>
                </div>
              )}

              {i.timeline && i.timeline.length > 0 && (
                <button onClick={() => setExpanded(open ? null : i._id)}
                  className="mt-2 text-xs text-gray-500 hover:text-gray-700 flex items-center gap-1">
                  {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />} History
                </button>
              )}
              {open && i.timeline && (
                <ol className="mt-2 border-l border-gray-200 pl-3 space-y-1">
                  {i.timeline.map((t, k) => (
                    <li key={k} className="text-xs text-gray-500">
                      <span className="font-medium text-gray-600">{EVENT_LABEL[t.event] ?? t.event}</span>
                      {t.byName ? ` · ${t.byName}` : ''} · {fmtDate(t.at)}
                      {t.note ? <div className="text-gray-500">“{t.note}”</div> : null}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )
        })}
      </div>

      {triaging && (
        <TriageModal incident={triaging} assignees={assignees} canMoney={canMoney}
          onClose={() => setTriaging(null)}
          onDone={() => { setTriaging(null); load() }} />
      )}
      {reassigning && (
        <TriageModal incident={reassigning} assignees={assignees} canMoney={canMoney} reassign
          onClose={() => setReassigning(null)}
          onDone={() => { setReassigning(null); load() }} />
      )}
    </div>
  )
}

const EVENT_LABEL: Record<string, string> = {
  reported: 'Reported', triaged_assigned: 'Assigned', triaged_dismissed: 'Dismissed',
  action_recorded: 'Action recorded', approved: 'Approved', sent_for_rework: 'Sent for rework',
  rejected: 'Rejected', expense_created: 'Expense created', reassigned: 'Reassigned', nudged: 'Nudged',
}

export function TriageModal({ incident, assignees, canMoney, reassign, onClose, onDone }: {
  incident: Incident; assignees: Assignee[]; canMoney: boolean
  // Same picker, two endpoints: fresh triage (assign or dismiss) vs. handing an already-assigned
  // incident to someone else (assign only — a reassign has nothing to dismiss).
  reassign?: boolean; onClose: () => void; onDone: () => void
}) {
  const [mode, setMode] = useState<'assign' | 'dismiss'>('assign')
  // "person:<uid>" or "role:<role>" — one assignee target keeps triage quick; the model supports more.
  const [assignTo, setAssignTo] = useState('')
  const [materials, setMaterials] = useState<IncidentMaterial[]>([])
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const submit = async () => {
    setBusy(true); setErr(null)
    try {
      if (mode === 'dismiss') {
        if (!reason.trim()) { setErr('Give a reason so the reporter knows why.'); setBusy(false); return }
        await apiPost(`/incidents/${incident._id}/triage`, { decision: 'dismiss', reason: reason.trim() })
      } else {
        if (!assignTo) { setErr('Pick who should do it.'); setBusy(false); return }
        const body: any = reassign ? {} : { decision: 'assign', materials }
        if (assignTo.startsWith('person:')) {
          const uid = assignTo.slice(7)
          const a = assignees.find(x => x.uid === uid)
          body.assignedUids = [uid]; body.assignedNames = [a?.displayName ?? '']
        } else {
          body.assignedRoles = [assignTo.slice(5)]
        }
        await apiPost(`/incidents/${incident._id}/${reassign ? 'reassign' : 'triage'}`, body)
      }
      onDone()
    } catch (e) {
      setErr(apiErrorMessage(e))
      if (apiErrorCode(e) === 'not_triageable' || apiErrorCode(e) === 'not_reassignable') onDone()  // someone else acted on it first
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md sm:rounded-xl rounded-t-xl max-h-[90vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold mb-1">{reassign ? 'Reassign incident' : 'Triage incident'}</h2>
        <div className="text-sm text-gray-500 mb-3">{incident.location || TYPE_LABEL[incident.type]} — {incident.notes}</div>

        {!reassign && (
          <div className="flex gap-1.5 mb-4">
            <button onClick={() => setMode('assign')}
              className={`flex-1 py-2 rounded-lg text-sm font-medium border ${mode === 'assign' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-gray-200 text-gray-600'}`}>Assign work</button>
            <button onClick={() => setMode('dismiss')}
              className={`flex-1 py-2 rounded-lg text-sm font-medium border ${mode === 'dismiss' ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>Dismiss</button>
          </div>
        )}

        {mode === 'assign' ? (
          <div className="space-y-3">
            <label className="text-xs font-medium text-gray-500 block">Assign to
              <select value={assignTo} onChange={e => setAssignTo(e.target.value)}
                className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white">
                <option value="">— pick a person or role —</option>
                <optgroup label="People">
                  {assignees.map(a => <option key={a.uid} value={`person:${a.uid}`}>{a.displayName}</option>)}
                </optgroup>
                <optgroup label="Roles (everyone with the role)">
                  {ASSIGNABLE_ROLES.map(r => <option key={r.value} value={`role:${r.value}`}>{r.label}</option>)}
                </optgroup>
              </select>
            </label>
            {!reassign && (
              <div>
                <span className="text-xs font-medium text-gray-500 block">Parts / materials needed (optional)</span>
                <div className="mt-1"><MaterialsEditor value={materials} onChange={setMaterials} showCost={canMoney} disabled={busy} /></div>
              </div>
            )}
          </div>
        ) : (
          <label className="text-xs font-medium text-gray-500 block">Why dismiss? — the reporter sees this
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm"
              placeholder="e.g. not a real problem / already handled elsewhere" />
          </label>
        )}

        {err && <div className="text-sm text-red-600 mt-2">{err}</div>}
        <div className="flex gap-2 pt-3">
          <button onClick={onClose} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
          <button onClick={submit} disabled={busy}
            className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50 flex items-center justify-center gap-1.5">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null}{mode === 'assign' ? (reassign ? 'Reassign' : 'Assign') : 'Dismiss'}
          </button>
        </div>
      </div>
    </div>
  )
}
