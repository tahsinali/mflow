import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'
import ConsumableFlagButton from './ConsumableFlagButton'

export default function BatchcodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const code = task.jobId?.batchCode
  const [total, setTotal] = useState(0)
  const complete = () => { if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ total, method: 'batchcode_logger' }) }

  return (
    <div className="space-y-3 mt-2">
      {code && <p className="text-[11px] text-gray-500 bg-white rounded-md px-2 py-1 shadow-sm">Code to apply: <b className="text-gray-800">{code}</b></p>}
      <IncrementalCountLogger jobId={jobId} taskType="packer_code_all_pouches" target={target}
        onTotalChange={setTotal} productSku={task.jobId?.clientSku ?? undefined}
        categories={['front_label', 'back_label', 'printed_pouch']} />
      <button onClick={complete} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Batch Coding'}
      </button>
      <ConsumableFlagButton />
    </div>
  )
}
