import { useState } from 'react'
import type { TaskFormProps } from '../types'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'
import BatchCodeInfo from './BatchCodeInfo'

// Apply Batch Code card. The old sample-print + QM-photo-review steps are folded in here: the packer
// confirms the QM approved the batch-code sample (a required checkbox) and logs the mass coding on one
// card. (In-flight jobs created before the fold still run their separate sample/review tasks upstream.)
export default function BatchcodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const [total, setTotal] = useState(0)
  const [qmApproved, setQmApproved] = useState(false)
  const complete = () => {
    if (!qmApproved) return
    if (!confirmOnTargetMismatch(total, target)) return
    onSubmit({ total, qmApproved: true, method: 'batchcode_logger' })
  }

  return (
    <div className="space-y-3 mt-2">
      <BatchCodeInfo job={task.jobId} />
      <label className="flex items-center gap-2 text-sm text-gray-700 rounded-lg border border-gray-200 px-3 py-2">
        <input type="checkbox" checked={qmApproved} onChange={e => setQmApproved(e.target.checked)} />
        <span>QM approved the batch-code sample</span>
      </label>
      <IncrementalCountLogger jobId={jobId} taskType="packer_code_all_pouches" target={target}
        onTotalChange={setTotal} productSku={task.jobId?.clientSku ?? undefined}
        categories={['front_label', 'back_label', 'jar_label', 'printed_pouch']} />
      <button onClick={complete} disabled={loading || !qmApproved}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Batch Coding'}
      </button>
      {!qmApproved && <p className="text-[11px] text-amber-600">Confirm the QM approved the batch-code sample to complete.</p>}
    </div>
  )
}
