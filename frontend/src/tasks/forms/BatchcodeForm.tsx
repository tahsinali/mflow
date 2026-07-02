import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'
import BatchCodeInfo from './BatchCodeInfo'

export default function BatchcodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const [total, setTotal] = useState(0)
  // W3: the QM's sample-photo review is folded in here as a required check, so there's no separate
  // review task — the packer confirms the QM signed off on the printed sample before mass coding.
  const [qmApproved, setQmApproved] = useState(false)
  const complete = () => { if (!qmApproved) return; if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ total, qmApproved: true, method: 'batchcode_logger' }) }

  return (
    <div className="space-y-3 mt-2">
      <BatchCodeInfo job={task.jobId} />
      <IncrementalCountLogger jobId={jobId} taskType="packer_code_all_pouches" target={target}
        onTotalChange={setTotal} productSku={task.jobId?.clientSku ?? undefined}
        categories={['front_label', 'back_label', 'jar_label', 'printed_pouch']} />
      <label className="flex items-start gap-2 text-sm text-gray-700 border border-gray-200 rounded-lg px-3 py-2">
        <input type="checkbox" checked={qmApproved} onChange={e => setQmApproved(e.target.checked)} className="mt-0.5" />
        <span>QM approved the batch-code sample photo</span>
      </label>
      <button onClick={complete} disabled={loading || !qmApproved}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Batch Coding'}
      </button>
      {!qmApproved && <p className="text-[11px] text-amber-600">Confirm QM sign-off on the sample to complete.</p>}
    </div>
  )
}
