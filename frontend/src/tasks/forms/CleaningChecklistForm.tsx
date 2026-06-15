import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import { priorBag, priorChecks } from './prior'

const ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']

export default function CleaningChecklistForm({ task, onSubmit, loading }: TaskFormProps) {
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const allDone = ITEMS.every(i => checks[i])
  return (
    <div className="space-y-3 mt-2">
      <ChecklistField items={ITEMS} checked={checks} onChange={setChecks} />
      <p className="text-xs text-gray-300">Photo capture deferred to a later week</p>
      <button onClick={() => onSubmit({ checks, method: 'cleaning_checklist' })} disabled={loading || !allDone}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Mark Clean Done'}
      </button>
    </div>
  )
}
