import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChoiceSelect from '../fields/ChoiceSelect'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorStr, priorEnum, priorChecks } from './prior'

const CLEAN_ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']

// Combined "ready the sieve" card (clicks-saving pass): mesh-grade select + mesh-integrity check +
// pre-run clean, all in one step. The three facts are still recorded individually in completionData
// (meshGrade / integrity / checks) so the HACCP record keeps its granularity. Integrity defaults to
// Intact (the clean case) — the siever flips it only if torn.
export default function SieveSetupForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [meshGrade, setMeshGrade] = useState(priorStr(prior, 'meshGrade', '40'))
  const [integrity, setIntegrity] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'integrity', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(prior))

  const allClean = CLEAN_ITEMS.every(i => checks[i])
  const ready = !!integrity && allClean

  return (
    <div className="space-y-3 mt-2">
      <ChoiceSelect label="Required mesh grade" value={meshGrade} options={['23', '28', '40', '120']} onChange={setMeshGrade} />

      <div>
        <p className="text-xs text-gray-600 mb-1">Mesh integrity — inspect for tears</p>
        <PassFailToggle value={integrity} onChange={setIntegrity} passLabel="✓ Intact" failLabel="✕ Torn" />
      </div>

      <div>
        <p className="text-xs text-gray-600 mb-1">Pre-run clean</p>
        <ChecklistField items={CLEAN_ITEMS} checked={checks} onChange={setChecks} />
      </div>

      <button onClick={() => ready && onSubmit({ meshGrade, integrity, checks, method: 'sieve_setup_form' })}
        disabled={loading || !ready}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Confirm Setup'}
      </button>
    </div>
  )
}
