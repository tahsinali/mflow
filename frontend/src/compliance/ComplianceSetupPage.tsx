import { useEffect, useState, useCallback } from 'react'
import { Plus, Trash2, Pencil } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'
import type { Schedule, Assignee, EquipmentOpt, ComplianceType, Frequency } from './types'
import { TYPE_LABEL, TYPE_PILL, FREQ_LABEL, fmtDate, ASSIGNABLE_ROLES, ROLE_LABEL } from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white'
const lbl = 'text-xs font-medium text-gray-500 block'
const TYPES: ComplianceType[] = ['maintenance', 'hygiene', 'pest']
const FREQS: Frequency[] = ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly']

interface Form {
  id?: string
  type: ComplianceType
  title: string
  target: string
  frequency: Frequency
  assignMode: 'person' | 'role'
  assignedTo: string
  assignedRole: string
  equipmentId: string
  checklist: string   // one item per line in the form; split to string[] on save
  questions: string   // ditto — yes/no questions
  requiresVerify: boolean
  nextDueAt: string
}
const empty: Form = { type: 'hygiene', title: '', target: '', frequency: 'daily', assignMode: 'person', assignedTo: '', assignedRole: '', equipmentId: '', checklist: '', questions: '', requiresVerify: false, nextDueAt: '' }

export default function ComplianceSetupPage() {
  const [rows, setRows] = useState<Schedule[]>([])
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [equipment, setEquipment] = useState<EquipmentOpt[]>([])
  const [form, setForm] = useState<Form | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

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

  const startEdit = (s: Schedule) => setForm({
    id: s._id, type: s.type, title: s.title, target: s.target ?? '', frequency: s.frequency,
    assignMode: s.assignedRole ? 'role' : 'person',
    assignedTo: s.assignedTo ?? '', assignedRole: s.assignedRole ?? '',
    equipmentId: s.equipmentId ?? '', checklist: (s.checklist ?? []).join('\n'), questions: (s.questions ?? []).join('\n'), requiresVerify: !!s.requiresVerify,
    nextDueAt: s.nextDueAt ? s.nextDueAt.slice(0, 10) : '',
  })

  const save = async () => {
    if (!form) return
    setErr(null)
    const assignee = assignees.find(a => a.uid === form.assignedTo)
    const asRole = form.assignMode === 'role'
    const body: Record<string, unknown> = {
      type: form.type, title: form.title, target: form.target, frequency: form.frequency,
      // Send exactly one side; the backend clears the other. Role fans out to everyone with the role.
      assignedRole: asRole ? form.assignedRole : '',
      assignedTo: asRole ? '' : form.assignedTo,
      assignedToName: asRole ? '' : (assignee?.displayName ?? ''),
      checklist: form.checklist.split('\n').map(s => s.trim()).filter(Boolean),
      questions: form.questions.split('\n').map(s => s.trim()).filter(Boolean),
      requiresVerify: form.requiresVerify,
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

  return (
    <div className="max-w-4xl mx-auto px-4 py-5">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-xl font-bold">Schedules &amp; Setup</h1>
        <button onClick={() => setForm(empty)} className="bg-indigo-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-indigo-700 flex items-center gap-1.5">
          <Plus className="w-4 h-4" /> New schedule
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-5">Define what recurs, how often, and who’s responsible. Each schedule feeds the assignee’s “My Compliance” and the daily overdue sweep.</p>

      {form && (
        <div className="bg-white border border-gray-200 rounded-lg p-4 mb-5">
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
            <div className={lbl}>Assign to
              <div className="flex gap-1 mt-0.5 mb-1.5">
                <button type="button" onClick={() => set({ assignMode: 'person' })}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium border ${form.assignMode === 'person' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-gray-200 text-gray-600'}`}>A person</button>
                <button type="button" onClick={() => set({ assignMode: 'role' })}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium border ${form.assignMode === 'role' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-gray-200 text-gray-600'}`}>A whole role</button>
              </div>
              {form.assignMode === 'person'
                ? <select className={`${inp} w-full`} value={form.assignedTo} onChange={e => set({ assignedTo: e.target.value })}>
                    <option value="">— unassigned —</option>
                    {assignees.map(a => <option key={a.uid} value={a.uid}>{a.displayName} ({a.roles[0] ?? '—'})</option>)}
                  </select>
                : <select className={`${inp} w-full`} value={form.assignedRole} onChange={e => set({ assignedRole: e.target.value })}>
                    <option value="">— pick a role —</option>
                    {ASSIGNABLE_ROLES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                  </select>}
              {form.assignMode === 'role' &&
                <p className="text-[11px] text-gray-400 mt-1">Everyone with this role must complete it each cycle — tracked per person.</p>}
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
            <label className="flex items-center gap-2 text-sm text-gray-600 sm:col-span-2 mt-1">
              <input type="checkbox" checked={form.requiresVerify} onChange={e => set({ requiresVerify: e.target.checked })} />
              Requires a second-person sign-off (verification)
            </label>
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
        {rows.map(s => (
          <div key={s._id} className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
            <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[s.type]}`}>{TYPE_LABEL[s.type].split(' ')[0]}</span>
            <div className="min-w-0 flex-1">
              <div className="font-medium text-sm">{s.title}</div>
              <div className="text-xs text-gray-400">
                {FREQ_LABEL[s.frequency]}{s.target ? ` · ${s.target}` : ''}
                {s.assignedRole ? ` · ${ROLE_LABEL(s.assignedRole)} (each)` : s.assignedToName ? ` · ${s.assignedToName}` : ' · unassigned'}
                {s.checklist?.length ? ` · ${s.checklist.length} checks` : ''}
                {s.questions?.length ? ` · ${s.questions.length} questions` : ''}
                {s.requiresVerify ? ' · verify' : ''} · {s.assignedRole ? 'from' : 'next'} {fmtDate(s.nextDueAt)}
              </div>
            </div>
            <button onClick={() => startEdit(s)} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"><Pencil className="w-4 h-4" /></button>
            <button onClick={() => deactivate(s._id)} className="p-1.5 rounded-lg hover:bg-red-50 text-red-500"><Trash2 className="w-4 h-4" /></button>
          </div>
        ))}
      </div>
    </div>
  )
}
