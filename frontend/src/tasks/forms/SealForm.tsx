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
  const productSku = task.jobId?.clientSku ?? undefined
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const [total, setTotal] = useState(0)
  const complete = () => { if (!confirmOnTargetMismatch(total, target)) return; onSubmit({ checks, total, method: 'seal_logger' }) }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Seal integrity check</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <IncrementalCountLogger jobId={jobId} taskType="packer_seal_pouches" target={target} onTotalChange={setTotal} productSku={productSku} />
      <button onClick={complete} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Sealing'}
      </button>
    </div>
  )
}
