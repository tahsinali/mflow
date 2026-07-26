// frontend/src/todos/TodoRegions.tsx
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { listTodos, getDirectory, type DirectoryUser } from './api'
import { TODO_ROLES } from './roles'
import TodoCard from './TodoCard'
import TodoSheet from './TodoSheet'
import type { Todo } from './types'

function Separator({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 my-3">
      <div className="flex-1 h-px bg-slate-300" />
      <span className="text-[11px] font-semibold text-slate-400 tracking-wide">{label}</span>
      <div className="flex-1 h-px bg-slate-300" />
    </div>
  )
}

export default function TodoRegions() {
  const { user } = useAuth()
  const [todos, setTodos] = useState<Todo[]>([])
  const [directory, setDirectory] = useState<DirectoryUser[]>([])
  const [sheet, setSheet] = useState<{ mode: 'create' | 'edit'; todo?: Todo } | null>(null)
  const load = useCallback(() => { listTodos('mine').then(setTodos).catch(() => setTodos([])) }, [])
  useEffect(() => { load() }, [load])
  // The assignee dropdown in the edit sheet needs the user directory — without it, opening a shared
  // to-do can't show (and would drop) its current assignee.
  useEffect(() => { getDirectory().then(setDirectory).catch(() => setDirectory([])) }, [])
  const nameByUid = useMemo(() => new Map(directory.map(u => [u.uid, u.name])), [directory])

  const isTodoUser = (user?.roles ?? []).some(r => (TODO_ROLES as string[]).includes(r))
  if (!isTodoUser) return null

  const isManager = (user?.roles ?? []).some(r => r === 'plant_manager' || r === 'ops_manager')
  const assigned = todos.filter(t => t.scope === 'shared' && t.status !== 'completed')
  const personal = todos.filter(t => t.scope === 'personal' && t.status !== 'completed')
  // The assignee must not delete a task assigned to them — only the creator, or a manager who is not
  // the assignee (oversight). Mirrors the backend canDelete.
  const canDelete = (t: Todo) => t.createdBy === user?.uid || (isManager && t.assignedTo !== user?.uid)

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between px-1">
        <span className="text-xs font-semibold text-slate-500">ASSIGNED TO ME <span className="text-slate-400">{assigned.length}</span></span>
        <button onClick={() => setSheet({ mode: 'create' })} className="text-xs text-blue-600">+ Add to-do</button>
      </div>
      {assigned.length ? assigned.map(t => <TodoCard key={t._id} todo={t} onTap={() => setSheet({ mode: 'edit', todo: t })} showAssignee />)
        : <p className="text-xs text-slate-400 px-1">Nothing assigned to you.</p>}

      <Separator label="PERSONAL" />
      {personal.length ? personal.map(t => <TodoCard key={t._id} todo={t} onTap={() => setSheet({ mode: 'edit', todo: t })} />)
        : <p className="text-xs text-slate-400 px-1">No personal to-dos.</p>}

      <Separator label="JOB TASKS" />

      {sheet && <TodoSheet mode={sheet.mode}
        todo={sheet.todo ? { ...sheet.todo, assigneeName: sheet.todo.assigneeName ?? nameByUid.get(sheet.todo.assignedTo ?? '') } : undefined}
        defaultScope={sheet.todo?.scope ?? 'personal'} canDelete={sheet.todo ? canDelete(sheet.todo) : false}
        assignees={directory} onClose={() => setSheet(null)} onSaved={load} />}
    </div>
  )
}
