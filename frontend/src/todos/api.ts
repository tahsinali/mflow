import { apiGet, apiPost, apiPatch, apiDelete } from '../api/client'
import type { Todo, TodoFilters, TodoView } from './types'

// Note: apiGet/apiPost/apiPatch/apiDelete already prefix paths with `/api` (see api/client.ts),
// so paths here are given relative to that — NOT `/api/todos`, just `/todos`.
export function listTodos(view: TodoView, f: TodoFilters = {}): Promise<Todo[]> {
  const p = new URLSearchParams({ view })
  if (f.q) p.set('q', f.q)
  if (f.assignee) p.set('assignee', f.assignee)
  if (f.status?.length) p.set('status', f.status.join(','))
  if (f.from) p.set('from', f.from)
  if (f.to) p.set('to', f.to)
  return apiGet<Todo[]>(`/todos?${p.toString()}`)
}
export const createTodo = (body: Partial<Todo>) => apiPost<Todo>('/todos', body)
export const updateTodo = (id: string, patch: Partial<Todo>) => apiPatch<Todo>(`/todos/${id}`, patch)
export const deleteTodo = (id: string) => apiDelete<{ ok: true }>(`/todos/${id}`)

// Assignable users (the seven roles) for the assignee picker + card name hydration (Task 4b).
export interface DirectoryUser { uid: string; name: string; roles: string[] }
export const getDirectory = () => apiGet<DirectoryUser[]>('/users/directory')
