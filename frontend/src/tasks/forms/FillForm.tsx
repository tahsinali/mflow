import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'

export default function FillForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const [total, setTotal] = useState(0)

  return (
    <div className="space-y-3 mt-2">
      <IncrementalCountLogger jobId={jobId} taskType="packer_fill_pouches" target={target} onTotalChange={setTotal} />
      <button onClick={() => onSubmit({ total, method: 'fill_logger' })} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Filling'}
      </button>
    </div>
  )
}
