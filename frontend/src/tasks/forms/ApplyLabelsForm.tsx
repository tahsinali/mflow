import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'

// WS-6 21b stickering step: log how many pouches have had labels applied, against the unit target.
export default function ApplyLabelsForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const [total, setTotal] = useState(0)
  const complete = () => { if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ total, method: 'apply_labels_logger' }) }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Apply product labels to the pouches</p>
      <IncrementalCountLogger jobId={jobId} taskType="packer_apply_labels" target={target} onTotalChange={setTotal} />
      <button onClick={complete} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Labelling'}
      </button>
    </div>
  )
}
