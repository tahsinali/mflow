import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import IncrementalCountLogger from './IncrementalCountLogger'
import { confirmOnTargetMismatch } from './targetWarn'
import { priorBag, priorChecks } from './prior'

const CHECKS = ['Seal intact across pouches', 'No leaks / open seams', 'Seal strength OK (peel test)']

export default function SealForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const [total, setTotal] = useState(0)
  // Seal's effective target = units actually FILLED upstream (reported by the logger), not the raw job
  // target — so the partial/full label + the over-cap guard match what's available to seal.
  const [effTarget, setEffTarget] = useState<number | null>(null)
  const complete = () => { if (!confirmOnTargetMismatch(total, effTarget)) return; onSubmit({ checks, total, method: 'seal_logger' }) }

  const isPartial = effTarget != null && effTarget > 0 && total > 0 && total < effTarget
  const label = total === 0 ? 'Log units to complete'
    : isPartial ? `Partially Complete (${total} of ${effTarget})`
    : 'Fully Complete'

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Seal integrity check</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <IncrementalCountLogger jobId={jobId} taskType="packer_seal_pouches" target={target}
        upstreamTaskType="packer_fill_pouches" onTotalChange={setTotal} onTargetChange={setEffTarget} />
      <button onClick={complete} disabled={loading || total === 0}
        className={`w-full text-white rounded-lg py-2.5 font-medium disabled:opacity-50 ${isPartial ? 'bg-amber-600' : 'bg-green-600'}`}>
        {loading ? 'Saving…' : label}
      </button>
    </div>
  )
}
