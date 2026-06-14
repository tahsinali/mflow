import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'

const CHECKS = ['Moisture test passed', 'PSD within spec', 'No foreign matter observed', 'Drums labelled correctly']

export default function QCGate1Form({ onSubmit, loading }: TaskFormProps) {
  const [checks, setChecks] = useState<Record<string, boolean>>({})
  const [note, setNote] = useState('')
  const [result, setResult] = useState<'pass' | 'fail' | null>(null)

  const submit = () => {
    if (!result) return
    onSubmit({ checks, note, result, method: 'qc_gate_1_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Confirm before release</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <label className="block text-xs text-gray-600">Note (optional)
        <input value={note} onChange={e => setNote(e.target.value)}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {result === 'fail' && <p className="text-xs text-red-600">Holding will quarantine the lot (qc_hold).</p>}
      <button onClick={submit} disabled={loading || !result}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate'}
      </button>
    </div>
  )
}
