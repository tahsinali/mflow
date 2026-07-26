export type TodoStatus = 'not_started' | 'in_progress' | 'completed'
export type TodoPriority = 'low' | 'medium' | 'high'
export type TodoScope = 'personal' | 'shared'
export type TodoView = 'mine' | 'all'

export interface Todo {
  _id: string
  scope: TodoScope
  title: string
  notes?: string
  status: TodoStatus
  priority: TodoPriority
  dueDate?: string
  assignedTo?: string
  assigneeName?: string   // hydrated client-side from the user directory when available
  completedAt?: string
  completedBy?: string
  createdBy: string
  createdAt: string
}

export interface TodoFilters {
  q?: string
  assignee?: string
  status?: TodoStatus[]
  from?: string
  to?: string
}
