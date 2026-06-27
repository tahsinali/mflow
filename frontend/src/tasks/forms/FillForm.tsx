import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'

export default function FillForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const productSku = task.jobId?.clientSku ?? undefined
  const [total, setTotal] = useState(0)
  const complete = () => { if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ total, method: 'fill_logger' }) }

  // Label reflects logged total vs target: nothing yet → can't complete; short → partial; else full.
  const isPartial = target != null && target > 0 && total > 0 && total < target
  const label = total === 0 ? 'Log units to complete'
    : isPartial ? `Partially Complete (${total} of ${target})`
    : 'Fully Complete'

  return (
    <div className="space-y-3 mt-2">
      <IncrementalCountLogger jobId={jobId} taskType="packer_fill_pouches" target={target}
        onTotalChange={setTotal} productSku={productSku} categories={['blank_pouch', 'jar']} />
      <button onClick={complete} disabled={loading || total === 0}
        className={`w-full text-white rounded-lg py-2.5 font-medium disabled:opacity-50 ${isPartial ? 'bg-amber-600' : 'bg-green-600'}`}>
        {loading ? 'Saving…' : label}
      </button>
    </div>
  )
}
