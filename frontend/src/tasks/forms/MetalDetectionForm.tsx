import { useState } from 'react'
import type { TaskFormProps } from '../types'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorStr, priorEnum } from './prior'

// Metal detection — HACCP critical control point. A fail quarantines the job (qc_hold).
export default function MetalDetectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [note, setNote] = useState(priorStr(prior, 'note'))
  const needsNote = result === 'fail'
  const canSubmit = !!result && (!needsNote || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit || !result) return
    onSubmit({ result, note: note.trim(), method: 'metal_detection_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Metal detection (CCP)</p>
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Pass" failLabel="✕ Fail" />
      {result === 'fail' && <p className="text-xs text-red-600">A fail will quarantine the job (qc_hold).</p>}
      <label className={`block text-xs ${needsNote ? 'text-amber-700' : 'text-gray-600'}`}>
        {needsNote ? 'Reason (required)' : 'Notes (optional)'}
        <input value={note} onChange={e => setNote(e.target.value)}
          className={`mt-1 w-full border rounded-lg px-3 py-2 text-sm ${needsNote ? 'border-amber-300' : 'border-gray-200'}`} />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Metal Detection'}
      </button>
    </div>
  )
}
