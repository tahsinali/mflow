import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChoiceSelect from '../fields/ChoiceSelect'
import { priorBag, priorStr } from './prior'

export default function SieveSetupForm({ task, onSubmit, loading }: TaskFormProps) {
  const [meshGrade, setMeshGrade] = useState(priorStr(priorBag(task), 'meshGrade', '40'))
  return (
    <div className="space-y-3 mt-2">
      <ChoiceSelect label="Required mesh grade" value={meshGrade} options={['23', '28', '40', '120']} onChange={setMeshGrade} />
      <button onClick={() => onSubmit({ meshGrade, method: 'sieve_setup_form' })} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Confirm Setup'}
      </button>
    </div>
  )
}
