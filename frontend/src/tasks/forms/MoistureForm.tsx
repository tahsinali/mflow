import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorNum, priorEnum } from './prior'

export default function MoistureForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [moisture, setMoisture] = useState<number | ''>(priorNum(prior, 'moisture'))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))

  const submit = () => {
    if (moisture === '' || !result) return
    onSubmit({ moisture: Number(moisture), result, method: 'moisture_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <NumberField label="Moisture %" value={moisture} onChange={setMoisture} placeholder="e.g. 12.0" step="0.1" />
      <PassFailToggle value={result} onChange={setResult} />
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold).</p>}
      <button onClick={submit} disabled={loading || moisture === '' || !result}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
