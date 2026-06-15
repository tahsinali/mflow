import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr } from './prior'

// QM assigns + releases the batch code (not system-generated). Releasing records it on
// the job; the packer batch-coding track depends on this task.
export default function ReleaseBatchCodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const [batchCode, setBatchCode] = useState(priorStr(priorBag(task), 'batchCode'))
  const exp = task.jobId?.expiryDate
  const fmt = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
  const submit = () => { if (!batchCode.trim()) return; onSubmit({ batchCode: batchCode.trim(), method: 'release_batch_code' }) }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">Packer batch-coding stays locked until you release the code.</p>
      <label className="block text-xs font-medium text-gray-600">Batch code (you assign)
        <input value={batchCode} onChange={e => setBatchCode(e.target.value)} placeholder="e.g. RG-260615"
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <p className="text-xs text-gray-500">Expiry: <b className="text-gray-700">{fmt(exp)}</b></p>
      <button onClick={submit} disabled={loading || !batchCode.trim()}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Release Batch Code'}
      </button>
    </div>
  )
}
