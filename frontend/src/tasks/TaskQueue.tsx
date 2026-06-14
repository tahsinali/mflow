import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'
import MillStatusBar from '../miller/MillStatusBar'

interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  jobId: { _id: string; product: string } | null
  completionData: Record<string, unknown>
}

export default function TaskQueue() {
  const { user, logout } = useAuth()
  const [tasks, setTasks] = useState<Task[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchTasks = async () => {
    try {
      const data = await apiGet<Task[]>('/tasks/my')
      setTasks(data)
      setError(null)
    } catch (err) {
      console.error(err)
      setError('Failed to load tasks')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchTasks()
    const interval = setInterval(fetchTasks, 30000)
    return () => clearInterval(interval)
  }, [])

  if (loading) return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <p className="text-gray-400">Loading tasks…</p>
    </div>
  )

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white border-b px-4 py-3 flex items-center justify-between sticky top-0">
        <div>
          <p className="text-xs text-gray-400">MFlow</p>
          <p className="font-semibold text-gray-900">{user?.displayName}</p>
        </div>
        <div className="flex items-center gap-2">
          {['plant_manager', 'quality_manager'].includes(user?.role ?? '') && (
            <a href="/config" className="text-sm text-blue-600 mr-3">Config</a>
          )}
          <button onClick={logout} className="text-sm text-gray-400">Sign out</button>
        </div>
      </div>
      <MillStatusBar />

      <div className="p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-500 uppercase tracking-wide">
          My Tasks ({tasks.length})
        </h2>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {error}
          </div>
        )}

        {!error && tasks.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400">No tasks assigned</p>
            <p className="text-sm text-gray-300 mt-1">Check back soon</p>
          </div>
        )}

        {tasks.map(task => (
          <TaskCard key={task._id} task={task} onComplete={fetchTasks} />
        ))}
      </div>
    </div>
  )
}
