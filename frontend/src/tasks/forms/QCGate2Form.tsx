import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorChecks, priorStr, priorEnum } from './prior'

const CHECKS = ['Correct label & batch code', 'Seal integrity', 'Fill weight in spec', 'No foreign matter']

// Final release gate before cartoning. A hold quarantines the job (qc_hold).
// #7/#8: Metal Detection (a HACCP CCP) is merged in here as the LAST check — its own discrete
// pass/fail (recorded as `metalDetection`, NOT folded into the generic checklist) so the CCP audit
// survives, while saving the operator a separate task/card. A MD fail forces the gate to Hold.
export default function QCGate2Form({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(prior))
  const [metalDetection, setMetalDetection] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'metalDetection', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [note, setNote] = useState(priorStr(prior, 'note'))

  // A metal-detection fail can never release: the effective gate result is a hold.
  const effectiveResult: 'pass' | 'fail' | 'not_tested' =
    metalDetection === 'fail' ? 'fail' : result
  const needsNote = effectiveResult === 'fail'
  const canSubmit = !!metalDetection && !!result && (!needsNote || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit || !effectiveResult) return
    onSubmit({ checks, metalDetection, result: effectiveResult, note: note.trim(), method: 'qc_gate_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Final release check</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      {/* Metal detection — discrete CCP, last in the list. */}
      <div className="border-t border-gray-100 pt-2">
        <p className="text-xs font-medium text-gray-600 mb-1">Metal detection <span className="text-[10px] font-bold text-purple-700 bg-purple-100 px-1.5 py-0.5 rounded-full">CCP</span></p>
        <PassFailToggle value={metalDetection} onChange={setMetalDetection} passLabel="✓ Pass" failLabel="✕ Fail" />
        {metalDetection === 'fail' && <p className="text-xs text-red-600 mt-1">A metal-detection fail will quarantine the job (qc_hold).</p>}
      </div>
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {effectiveResult === 'fail' && <p className="text-xs text-red-600">Holding will quarantine the job (qc_hold).</p>}
      <label className={`block text-xs ${needsNote ? 'text-amber-700' : 'text-gray-600'}`}>
        {needsNote ? 'Reason (required)' : 'Notes (optional)'}
        <input value={note} onChange={e => setNote(e.target.value)}
          className={`mt-1 w-full border rounded-lg px-3 py-2 text-sm ${needsNote ? 'border-amber-300' : 'border-gray-200'}`} />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate'}
      </button>
    </div>
  )
}
