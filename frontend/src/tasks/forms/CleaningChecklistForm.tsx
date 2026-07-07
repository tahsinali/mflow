import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import { priorBag, priorChecks } from './prior'

const ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']

export default function CleaningChecklistForm({ task, onSubmit, loading }: TaskFormProps) {
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const allDone = ITEMS.every(i => checks[i])

  // W8: skip the post-run clean when the SAME variety sieves next — mirrors milling's "no clean needed".
  // Safe because the next job's Sieve Setup includes a pre-run clean that re-verifies before it runs.
  const skip = () => {
    if (!window.confirm('Skip the post-run clean because the same variety sieves next?\n\nThe next job\'s Sieve Setup pre-clean will re-verify. Only skip if the very next sieve is the same variety.')) return
    onSubmit({ skipped: true, reason: 'Same variety continuing — no clean needed', method: 'cleaning_checklist' })
  }

  return (
    <div className="space-y-3 mt-2">
      <ChecklistField items={ITEMS} checked={checks} onChange={setChecks} />
      <p className="text-xs text-gray-300">Photo capture deferred to a later week</p>
      <button onClick={() => onSubmit({ checks, method: 'cleaning_checklist' })} disabled={loading || !allDone}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Mark Clean Done'}
      </button>
      <button onClick={skip} disabled={loading}
        className="w-full border border-gray-300 text-gray-600 rounded-lg py-2 text-sm disabled:opacity-50">
        No clean needed (same variety next)
      </button>
    </div>
  )
}
