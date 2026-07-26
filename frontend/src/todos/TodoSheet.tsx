import { useState } from 'react'
import { createTodo, updateTodo, deleteTodo } from './api'
import type { Todo, TodoPriority, TodoScope, TodoStatus } from './types'

const asDateInput = (iso?: string) => iso ? iso.slice(0, 10) : ''

export default function TodoSheet({ mode, todo, defaultScope = 'shared', canDelete, assignees = [], onClose, onSaved }: {
  mode: 'create' | 'edit'
  todo?: Todo
  defaultScope?: TodoScope
  canDelete?: boolean
  assignees?: { uid: string; name: string }[]
  onClose: () => void
  onSaved: () => void
}) {
  const [scope, setScope] = useState<TodoScope>(todo?.scope ?? defaultScope)
  const [title, setTitle] = useState(todo?.title ?? '')
  const [notes, setNotes] = useState(todo?.notes ?? '')
  const [priority, setPriority] = useState<TodoPriority>(todo?.priority ?? 'medium')
  const [status, setStatus] = useState<TodoStatus>(todo?.status ?? 'not_started')
  const [dueDate, setDueDate] = useState(asDateInput(todo?.dueDate))
  const [assignedTo, setAssignedTo] = useState(todo?.assignedTo ?? '')
  const [busy, setBusy] = useState(false)

  async function save() {
    if (!title.trim()) return
    setBusy(true)
    try {
      const body: Partial<Todo> = {
        scope, title: title.trim(), notes, priority,
        dueDate: dueDate || undefined,
        assignedTo: scope === 'shared' ? (assignedTo || undefined) : undefined,
      }
      if (mode === 'create') await createTodo(body)
      else await updateTodo(todo!._id, { ...body, status })
      onSaved(); onClose()
    } finally { setBusy(false) }
  }
  async function remove() {
    if (!todo) return
    setBusy(true)
    try { await deleteTodo(todo._id); onSaved(); onClose() } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/30" onClick={onClose}>
      <div className="bg-[#eef1f5] w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="bg-white px-4 py-3 flex items-center justify-between border-b sticky top-0">
          <span className="font-bold text-slate-800 text-sm">{mode === 'create' ? 'New to-do' : 'Edit to-do'}</span>
          <button className="text-slate-400 text-lg leading-none" onClick={onClose}>×</button>
        </div>
        <div className="p-3 space-y-3">
          <div className="bg-white rounded-lg shadow-sm p-3 space-y-3">
            <div>
              <label className="text-[11px] font-semibold text-slate-500">Title *</label>
              <input className="w-full border rounded p-2 text-sm mt-1" value={title} onChange={e => setTitle(e.target.value)} />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-500">Updates</label>
              <textarea className="w-full border rounded p-2 text-sm mt-1" rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-500">List</label>
              <div className="flex gap-1.5 mt-1">
                {(['personal', 'shared'] as TodoScope[]).map(s => (
                  <button key={s} type="button" onClick={() => setScope(s)}
                    className={`flex-1 text-xs rounded-full px-2 py-1.5 border ${scope === s ? 'bg-blue-600 text-white border-blue-600' : 'border-slate-300 text-slate-600'}`}>
                    {s === 'personal' ? 'Personal (private)' : 'Shared (team)'}</button>
                ))}
              </div>
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-slate-500">Priority</label>
                <select className="w-full border rounded p-2 text-sm mt-1" value={priority} onChange={e => setPriority(e.target.value as TodoPriority)}>
                  <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
                </select>
              </div>
              <div className="flex-1">
                <label className="text-[11px] font-semibold text-slate-500">Due date</label>
                <input type="date" className="w-full border rounded p-2 text-sm mt-1" value={dueDate} onChange={e => setDueDate(e.target.value)} />
              </div>
            </div>
            {mode === 'edit' && (
              <div>
                <label className="text-[11px] font-semibold text-slate-500">Status</label>
                <select className="w-full border rounded p-2 text-sm mt-1" value={status} onChange={e => setStatus(e.target.value as TodoStatus)}>
                  <option value="not_started">Not started</option><option value="in_progress">In progress</option><option value="completed">Completed</option>
                </select>
              </div>
            )}
            {scope === 'shared' && (
              <div>
                <label className="text-[11px] font-semibold text-slate-500">Assign to <span className="font-normal text-slate-400">(7 oversight roles)</span></label>
                <select className="w-full border rounded p-2 text-sm mt-1" value={assignedTo} onChange={e => setAssignedTo(e.target.value)}>
                  <option value="">Unassigned</option>
                  {/* Always include the CURRENT assignee as an option — even if the directory hasn't
                      loaded or the person was deactivated — so opening the card keeps the assignment
                      instead of silently showing (and saving) "Unassigned". */}
                  {assignedTo && !assignees.some(a => a.uid === assignedTo) && (
                    <option value={assignedTo}>{todo?.assigneeName || 'Currently assigned'}</option>
                  )}
                  {assignees.map(a => <option key={a.uid} value={a.uid}>{a.name}</option>)}
                </select>
              </div>
            )}
          </div>
          <button disabled={busy} onClick={save} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
            {busy ? 'Saving…' : 'Save to-do'}</button>
          {mode === 'edit' && canDelete && (
            <button disabled={busy} onClick={remove} className="w-full text-red-600 rounded-lg py-1.5 text-sm">Delete</button>
          )}
          <button onClick={onClose} className="w-full text-slate-500 rounded-lg py-1.5 text-sm">Cancel</button>
        </div>
      </div>
    </div>
  )
}
