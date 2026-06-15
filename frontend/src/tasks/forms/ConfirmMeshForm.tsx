import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorEnum } from './prior'

export default function ConfirmMeshForm({ task, onSubmit, loading }: TaskFormProps) {
  const [meshGrade, setMeshGrade] = useState<string>('—')
  const [integrity, setIntegrity] = useState<'pass' | 'fail' | null>(priorEnum(priorBag(task), 'integrity', ['pass', 'fail'] as const))

  useEffect(() => {
    if (!task.jobId) return
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${task.jobId._id}`)
      .then(tasks => {
        const setup = tasks.find(t => t.taskType === 'siever_sieve_setup')
        if (setup?.completionData?.meshGrade) setMeshGrade(String(setup.completionData.meshGrade))
      }).catch(() => {})
  }, [task.jobId])

  return (
    <div className="space-y-3 mt-2">
      <div className="bg-white rounded-lg p-3 text-center"><p className="text-xs text-gray-400">Required mesh</p><p className="text-2xl font-bold">{meshGrade}</p></div>
      <p className="text-xs text-gray-600">Mesh integrity — inspect for tears</p>
      <PassFailToggle value={integrity} onChange={setIntegrity} passLabel="✓ Intact" failLabel="✕ Torn" />
      <button onClick={() => integrity && onSubmit({ meshGrade, integrity, method: 'confirm_mesh_form' })}
        disabled={loading || !integrity}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Confirm & Continue'}
      </button>
    </div>
  )
}
