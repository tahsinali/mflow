import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorChecks, priorStr, priorEnum } from './prior'

const CHECKS = ['Correct label & batch code', 'Seal integrity', 'Fill weight in spec', 'No foreign matter']

// Final release gate before cartoning. A hold quarantines the job (qc_hold).
export default function QCGate2Form({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(prior))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const [note, setNote] = useState(priorStr(prior, 'note'))
  const needsNote = result === 'fail'
  const canSubmit = !!result && (!needsNote || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit || !result) return
    onSubmit({ checks, result, note: note.trim(), method: 'qc_gate_2_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Final release check</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {result === 'fail' && <p className="text-xs text-red-600">Holding will quarantine the job (qc_hold).</p>}
      <label className={`block text-xs ${needsNote ? 'text-amber-700' : 'text-gray-600'}`}>
        {needsNote ? 'Reason (required)' : 'Notes (optional)'}
        <input value={note} onChange={e => setNote(e.target.value)}
          className={`mt-1 w-full border rounded-lg px-3 py-2 text-sm ${needsNote ? 'border-amber-300' : 'border-gray-200'}`} />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate 2'}
      </button>
    </div>
  )
}
