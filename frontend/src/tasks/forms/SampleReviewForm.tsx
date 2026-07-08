import { useState } from 'react'
import type { TaskFormProps } from '../types'

// "Ask QM to review Batch Code" card (packer_print_sample_pouches): the packer prints + photographs the
// sample, the QM eyeballs it, and the packer confirms the QM signed off before mass coding proceeds.
// The QM-approval checkbox lives HERE (the review step), not on the later Apply Batch Code card.
// (The batch-code details are already rendered above the form by TaskCard via BATCH_CODE_STEPS.)
export default function SampleReviewForm({ onSubmit, loading }: TaskFormProps) {
  const [qmApproved, setQmApproved] = useState(false)
  const complete = () => { if (!qmApproved) return; onSubmit({ qmApproved: true, method: 'sample_review' }) }

  return (
    <div className="space-y-3 mt-2">
      <label className="flex items-start gap-2 text-sm text-gray-700 border border-gray-200 rounded-lg px-3 py-2">
        <input type="checkbox" checked={qmApproved} onChange={e => setQmApproved(e.target.checked)} className="mt-0.5" />
        <span>QM approved the batch code sample</span>
      </label>
      <button onClick={complete} disabled={loading || !qmApproved}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Verified'}
      </button>
      {!qmApproved && <p className="text-[11px] text-amber-600">Confirm QM sign-off on the sample to complete.</p>}
    </div>
  )
}
