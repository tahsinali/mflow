import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'
import ConsumableFlagButton from './ConsumableFlagButton'

export default function FillForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const productSku = task.jobId?.clientSku ?? undefined
  const [total, setTotal] = useState(0)
  const complete = () => { if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ total, method: 'fill_logger' }) }

  return (
    <div className="space-y-3 mt-2">
      <IncrementalCountLogger jobId={jobId} taskType="packer_fill_pouches" target={target}
        onTotalChange={setTotal} productSku={productSku} categories={['blank_pouch']} />
      <button onClick={complete} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Filling'}
      </button>
      <ConsumableFlagButton />
    </div>
  )
}
