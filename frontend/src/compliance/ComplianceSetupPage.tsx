import { useEffect, useState, useCallback, useRef } from 'react'
import { Plus, Trash2, Pencil } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'
import type { Schedule, Assignee, EquipmentOpt, ComplianceType, Frequency } from './types'
import {
  TYPE_LABEL, TYPE_PILL, FREQ_LABEL, fmtDate, ASSIGNABLE_ROLES, ROLE_LABEL,
  scheduleUids, scheduleNames, scheduleRoles, scheduleFansOut,
} from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white'
const lbl = 'text-xs font-medium text-gray-500 block'
const TYPES: ComplianceType[] = ['maintenance', 'hygiene', 'pest', 'general']
const FREQS: Frequency[] = ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly']

interface Form {
  id?: string
  type: ComplianceType
  title: string
  target: string
  frequency: Frequency
  assignedUids: string[]
  assignedRoles: string[]
  equipmentId: string
  checklist: string   // one item per line in the form; split to string[] on save
  questions: string   // ditto — yes/no questions
  materials: string   // reference-only "what to bring", one item per line
  requiresVerify: boolean
  verifierUids: string[]   // specific people who sign off; empty ⇒ the auto role-ladder decides
  verifierNames: string[]  // parallel to verifierUids — kept so a deactivated verifier can still be named
  nextDueAt: string
}
const empty: Form = { type: 'hygiene', title: '', target: '', frequency: 'daily', assignedUids: [], assignedRoles: [], equipmentId: '', checklist: '', questions: '', materials: '', requiresVerify: false, verifierUids: [], verifierNames: [], nextDueAt: '' }

// Toggle a value in/out of a selection array, preserving order of first selection.
const toggle = (list: string[], v: string) => list.includes(v) ? list.filter(x => x !== v) : [...list, v]

// One-line "who owns this" for the schedule list. Names beyond the first two collapse into a count
// so a schedule fanned out to eight people doesn't blow the row open.
function assignmentSummary(s: Schedule): string {
  const names = scheduleNames(s).filter(Boolean)
  const uidCount = scheduleUids(s).length
  const roles = scheduleRoles(s).map(r => `${ROLE_LABEL(r)} (each)`)
  const people = names.length === 0 ? (uidCount ? `${uidCount} people` : '')
    : names.length <= 2 ? names.join(', ')
    : `${names.slice(0, 2).join(', ')} +${names.length - 2}`
  const parts = [people, ...roles].filter(Boolean)
  return parts.length ? parts.join(', ') : 'unassigned'
}

export default function ComplianceSetupPage() {
  const [rows, setRows] = useState<Schedule[]>([])
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [equipment, setEquipment] = useState<EquipmentOpt[]>([])
  const [form, setForm] = useState<Form | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // The form sits above the list; tapping "edit" on a row scrolled below it left the form out of
  // view with no cue to scroll up. `openSeq` fires the scroll only when the form is OPENED (by
  // startEdit or "New schedule"), not on every keystroke — `form` itself changes on every edit
  // (set() always makes a new object), so keying the effect on `form` directly would fight typing.
  const formRef = useRef<HTMLDivElement>(null)
  const [openSeq, setOpenSeq] = useState(0)
  useEffect(() => {
    if (openSeq > 0) formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [openSeq])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [s, a, e] = await Promise.all([
        apiGet<{ schedules: Schedule[] }>('/compliance/schedules'),
        apiGet<{ assignees: Assignee[] }>('/compliance/assignees'),
        apiGet<{ equipment: EquipmentOpt[] }>('/compliance/equipment'),
      ])
      setRows(s.schedules); setAssignees(a.assignees); setEquipment(e.equipment)
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const set = (u: Partial<Form>) => setForm(f => ({ ...(f as Form), ...u }))

  const startEdit = (s: Schedule) => {
    setForm({
      id: s._id, type: s.type, title: s.title, target: s.target ?? '', frequency: s.frequency,
      assignedUids: scheduleUids(s), assignedRoles: scheduleRoles(s),
      equipmentId: s.equipmentId ?? '', checklist: (s.checklist ?? []).join('\n'), questions: (s.questions ?? []).join('\n'),
      materials: (s.materials ?? []).map(m => m.item).join('\n'), requiresVerify: !!s.requiresVerify,
      verifierUids: s.verifierUids ?? [], verifierNames: s.verifierNames ?? [],
      nextDueAt: s.nextDueAt ? s.nextDueAt.slice(0, 10) : '',
    })
    setOpenSeq(n => n + 1)
  }

  // A named verifier whose account has since been deactivated/deleted drops out of the active
  // assignee list. Surface those (name from the stored parallel array) so the admin can reassign.
  const staleVerifiers = (uids: string[], names: string[]) =>
    uids.map((u, i) => ({ uid: u, name: names[i] || 'a removed user' }))
      .filter(v => !assignees.some(a => a.uid === v.uid))

  const save = async () => {
    if (!form) return
    setErr(null)
    // Verifiers only apply when verification is on. Persist only the still-active picks: a stale
    // (deactivated) verifier the admin didn't replace drops off here rather than being written back,
    // which is exactly the reassign nudge — and if that empties the list, routing reverts to the ladder.
    const verifierUids = form.requiresVerify
      ? form.verifierUids.filter(u => assignees.some(a => a.uid === u))
      : []
    const body: Record<string, unknown> = {
      type: form.type, title: form.title, target: form.target, frequency: form.frequency,
      // People and roles are independent — a schedule may carry both. Names ride along positionally
      // so the server can denormalise them for display without a second lookup.
      assignedUids: form.assignedUids,
      assignedNames: form.assignedUids.map(u => assignees.find(a => a.uid === u)?.displayName ?? ''),
      assignedRoles: form.assignedRoles,
      checklist: form.checklist.split('\n').map(s => s.trim()).filter(Boolean),
      questions: form.questions.split('\n').map(s => s.trim()).filter(Boolean),
      // Reference-only "what to bring" — sent as {item} objects the server allowlists into materials.
      materials: form.materials.split('\n').map(s => s.trim()).filter(Boolean).map(item => ({ item })),
      requiresVerify: form.requiresVerify,
      verifierUids,
      verifierNames: verifierUids.map(u => assignees.find(a => a.uid === u)?.displayName ?? ''),
      equipmentId: form.type === 'maintenance' && form.equipmentId ? form.equipmentId : undefined,
      nextDueAt: form.nextDueAt || undefined,
    }
    try {
      if (form.id) await apiPatch(`/compliance/schedules/${form.id}`, body)
      else await apiPost('/compliance/schedules', body)
      setForm(null); load()
    } catch (e) { setErr(apiErrorMessage(e)) }
  }

  const deactivate = async (id: string) => {
    if (!confirm('Retire this schedule? Past log entries are kept.')) return
    await apiPost(`/compliance/schedules/${id}/deactivate`); load()
  }

  // Mirrors the server's fansOut(): more than one person on the hook ⇒ per-person due dates.
  const fansOutNow = !!form && (form.assignedRoles.length > 0 || form.assignedUids.length > 1)

  return (
    <div className="max-w-4xl mx-auto px-4 py-5">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-xl font-bold">Schedules &amp; Setup</h1>
        <button onClick={() => { setForm(empty); setOpenSeq(n => n + 1) }} className="bg-indigo-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-indigo-700 flex items-center gap-1.5">
          <Plus className="w-4 h-4" /> New schedule
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-5">Define what recurs, how often, and who’s responsible. Each schedule feeds the assignee’s “My Compliance” and the daily overdue sweep.</p>

      {form && (
        <div ref={formRef} className="bg-white border border-gray-200 rounded-lg p-4 mb-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className={lbl}>Type
              <select className={`${inp} mt-0.5 w-full`} value={form.type} onChange={e => set({ type: e.target.value as ComplianceType })}>
                {TYPES.map(t => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
              </select>
            </label>
            <label className={lbl}>Frequency
              <select className={`${inp} mt-0.5 w-full`} value={form.frequency} onChange={e => set({ frequency: e.target.value as Frequency })}>
                {FREQS.map(f => <option key={f} value={f}>{FREQ_LABEL[f]}</option>)}
              </select>
            </label>
            <label className={`${lbl} sm:col-span-2`}>Activity
              <input className={`${inp} mt-0.5 w-full`} placeholder="e.g. Daily sifter cleaning" value={form.title} onChange={e => set({ title: e.target.value })} />
            </label>
            {form.type === 'maintenance'
              ? <label className={lbl}>Machine
                  <select className={`${inp} mt-0.5 w-full`} value={form.equipmentId} onChange={e => set({ equipmentId: e.target.value })}>
                    <option value="">—</option>
                    {equipment.map(eq => <option key={eq._id} value={eq._id}>{eq.name}</option>)}
                  </select>
                </label>
              : <label className={lbl}>Zone / location
                  <input className={`${inp} mt-0.5 w-full`} placeholder="e.g. Packing hall" value={form.target} onChange={e => set({ target: e.target.value })} />
                </label>}
            <div className={`${lbl} sm:col-span-2`}>Assign to
              <div className="grid sm:grid-cols-2 gap-2 mt-0.5">
                <div className="border border-gray-200 rounded-lg bg-white">
                  <div className="text-[11px] text-gray-400 px-2.5 pt-2 pb-1">People</div>
                  <div className="max-h-40 overflow-y-auto px-2.5 pb-2 space-y-1">
                    {assignees.length === 0 && <div className="text-xs text-gray-400 py-1">No active users.</div>}
                    {assignees.map(a => (
                      <label key={a.uid} className="flex items-center gap-2 text-sm text-gray-700 font-normal">
                        <input type="checkbox" checked={form.assignedUids.includes(a.uid)}
                          onChange={() => set({ assignedUids: toggle(form.assignedUids, a.uid) })} />
                        <span className="truncate">{a.displayName} <span className="text-gray-400">({a.roles[0] ?? '—'})</span></span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="border border-gray-200 rounded-lg bg-white">
                  <div className="text-[11px] text-gray-400 px-2.5 pt-2 pb-1">Whole roles</div>
                  <div className="max-h-40 overflow-y-auto px-2.5 pb-2 space-y-1">
                    {ASSIGNABLE_ROLES.map(r => (
                      <label key={r.value} className="flex items-center gap-2 text-sm text-gray-700 font-normal">
                        <input type="checkbox" checked={form.assignedRoles.includes(r.value)}
                          onChange={() => set({ assignedRoles: toggle(form.assignedRoles, r.value) })} />
                        <span className="truncate">{r.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-gray-400 mt-1 font-normal">
                {form.assignedUids.length === 0 && form.assignedRoles.length === 0
                  ? 'Unassigned — nobody will see this in their list.'
                  : fansOutNow
                    ? 'Each person listed (and everyone holding a selected role) must complete this every cycle — tracked per person.'
                    : 'One owner — completing it advances the schedule to its next due date.'}
              </p>
            </div>
            <label className={lbl}>First due
              <input type="date" className={`${inp} mt-0.5 w-full`} value={form.nextDueAt} onChange={e => set({ nextDueAt: e.target.value })} />
            </label>
            <label className={`${lbl} sm:col-span-2`}>Checklist items (one per line)
              <textarea className={`${inp} mt-0.5 w-full font-normal`} rows={4}
                placeholder={'Hands washed\nJewellery removed\nNails not painted'}
                value={form.checklist} onChange={e => set({ checklist: e.target.value })} />
              <span className="text-[11px] text-gray-400 font-normal">
                Each line becomes a checkbox the worker ticks when recording this activity. Leave blank for none. Max 20.
              </span>
            </label>
            <label className={`${lbl} sm:col-span-2`}>Yes / No questions (one per line)
              <textarea className={`${inp} mt-0.5 w-full font-normal`} rows={3}
                placeholder={'Any pest sighting?\nMachine guard in place?'}
                value={form.questions} onChange={e => set({ questions: e.target.value })} />
              <span className="text-[11px] text-gray-400 font-normal">
                Each line the worker answers Yes or No. Use for questions where “No” is a real answer worth recording, not just an unticked box. Max 20.
              </span>
            </label>
            <label className={`${lbl} sm:col-span-2`}>Materials to bring (one per line)
              <textarea className={`${inp} mt-0.5 w-full font-normal`} rows={2}
                placeholder={'Food-grade grease\nLint-free cloth'}
                value={form.materials} onChange={e => set({ materials: e.target.value })} />
              <span className="text-[11px] text-gray-400 font-normal">
                Reference list shown to the worker — what to carry for this task. Not a stock deduction. Leave blank for none.
              </span>
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-600 sm:col-span-2 mt-1">
              <input type="checkbox" checked={form.requiresVerify} onChange={e => set({ requiresVerify: e.target.checked })} />
              Requires a second-person sign-off (verification)
            </label>
            {form.requiresVerify && (
              <div className={`${lbl} sm:col-span-2`}>Verifier
                <div className="border border-gray-200 rounded-lg bg-white mt-0.5">
                  <div className="max-h-40 overflow-y-auto px-2.5 py-2 space-y-1">
                    {assignees.length === 0 && <div className="text-xs text-gray-400 py-1">No active users.</div>}
                    {assignees.map(a => (
                      <label key={a.uid} className="flex items-center gap-2 text-sm text-gray-700 font-normal">
                        <input type="checkbox" checked={form.verifierUids.includes(a.uid)}
                          onChange={() => set({ verifierUids: toggle(form.verifierUids, a.uid) })} />
                        <span className="truncate">{a.displayName} <span className="text-gray-400">({a.roles[0] ?? '—'})</span></span>
                      </label>
                    ))}
                  </div>
                </div>
                {staleVerifiers(form.verifierUids, form.verifierNames).length > 0 && (
                  <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mt-1 font-normal">
                    ⚠ {staleVerifiers(form.verifierUids, form.verifierNames).map(v => v.name).join(', ')} no
                    longer {staleVerifiers(form.verifierUids, form.verifierNames).length > 1 ? 'have active accounts' : 'has an active account'} —
                    pick someone else to verify. Saving without a replacement reverts this schedule to the automatic verifier ladder.
                  </p>
                )}
                <p className="text-[11px] text-gray-400 mt-1 font-normal">
                  {form.verifierUids.filter(u => assignees.some(a => a.uid === u)).length === 0
                    ? 'No one named — verification routes to the default ladder (the performer’s supervisor, up to plant manager).'
                    : 'Only the people picked here can sign off (never the person who did the work). Overrides the automatic ladder.'}
                </p>
              </div>
            )}
          </div>
          {err && <div className="text-sm text-red-600 mt-2">{err}</div>}
          <div className="flex gap-2 mt-3">
            <button onClick={save} disabled={!form.title || !form.frequency} className="bg-emerald-600 text-white rounded-lg px-4 py-2 text-sm hover:bg-emerald-700 disabled:opacity-50">{form.id ? 'Save changes' : 'Create schedule'}</button>
            <button onClick={() => { setForm(null); setErr(null) }} className="border border-gray-200 rounded-lg px-4 py-2 text-sm hover:bg-gray-50">Cancel</button>
          </div>
        </div>
      )}

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      <div className="space-y-2">
        {rows.map(s => {
          const stale = s.requiresVerify ? staleVerifiers(s.verifierUids ?? [], s.verifierNames ?? []) : []
          const verifierNames = (s.verifierNames ?? []).filter(Boolean)
          const verifyLabel = !s.requiresVerify ? ''
            : verifierNames.length ? ` · verify: ${verifierNames.join(', ')}`
            : ' · verify'
          return (
          <div key={s._id} className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
            <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[s.type]}`}>{TYPE_LABEL[s.type].split(' ')[0]}</span>
            <div className="min-w-0 flex-1">
              <div className="font-medium text-sm">{s.title}</div>
              <div className="text-xs text-gray-400">
                {FREQ_LABEL[s.frequency]}{s.target ? ` · ${s.target}` : ''}
                {` · ${assignmentSummary(s)}`}
                {s.checklist?.length ? ` · ${s.checklist.length} checks` : ''}
                {s.questions?.length ? ` · ${s.questions.length} questions` : ''}
                {verifyLabel} · {scheduleFansOut(s) ? 'from' : 'next'} {fmtDate(s.nextDueAt)}
              </div>
              {stale.length > 0 && (
                <div className="text-[11px] text-amber-700 mt-0.5">
                  ⚠ Verifier {stale.map(v => v.name).join(', ')} no longer active — reassign.
                </div>
              )}
            </div>
            <button onClick={() => startEdit(s)} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"><Pencil className="w-4 h-4" /></button>
            <button onClick={() => deactivate(s._id)} className="p-1.5 rounded-lg hover:bg-red-50 text-red-500"><Trash2 className="w-4 h-4" /></button>
          </div>
          )
        })}
      </div>
    </div>
  )
}
