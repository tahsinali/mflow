import { useState } from 'react'
import { apiPost } from '../api/client'
import type { Task } from './types'

// Shows the fill method as a pill, and (while in progress) lets the packer flip machine↔manual.
// The switch warns but never blocks; the backend re-times the step and alarms managers.
export default function FillMethodBadge({ task, onSwitched }: { task: Task; onSwitched: () => void }) {
  const [busy, setBusy] = useState(false)
  const method = task.fillMethod ?? 'manual'
  const other = method === 'machine' ? 'manual' : 'machine'
  const label = method === 'machine' ? 'Machine filled' : 'Manually filled'
  const pillCls = method === 'machine' ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'

  const switchMethod = async () => {
    if (!confirm(`Switch this job from ${method} to ${other} filling?\n\nThis will be flagged to managers and re-times the step against the ${other} benchmark. Continue?`)) return
    setBusy(true)
    try { await apiPost(`/tasks/${task._id}/fill-method`, { fillMethod: other }); onSwitched() }
    catch { alert("Couldn't switch fill method — check the connection.") }
    finally { setBusy(false) }
  }

  return (
    <div className="flex items-center gap-2 text-xs mb-2">
      <span className={`px-2 py-0.5 rounded-full font-medium ${pillCls}`}>{label}</span>
      {task.fillMethodOverridden && <span className="text-gray-400">· switched</span>}
      {task.status === 'in_progress' && (
        <button onClick={switchMethod} disabled={busy} className="text-blue-600 underline disabled:opacity-40">
          {busy ? 'switching…' : `Switch to ${other}`}
        </button>
      )}
    </div>
  )
}
