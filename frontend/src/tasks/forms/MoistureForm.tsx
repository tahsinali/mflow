import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorNum, priorEnum, priorStr } from './prior'

// Intermediate goods quality check (post-sieving): moisture, ash, gluten, PSD, sensory (immediate
// + 3 hrs) and notes. Advisory — does NOT gate/quarantine the job (see taskEngine gating set).
export default function MoistureForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [moisture, setMoisture] = useState<number | ''>(priorNum(prior, 'moisture'))
  const [ash, setAsh] = useState<number | ''>(priorNum(prior, 'ash'))
  const [gluten, setGluten] = useState<number | ''>(priorNum(prior, 'gluten'))
  const [psd, setPsd] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'psd', ['pass', 'fail'] as const))
  const [sensoryImmediate, setSensoryImmediate] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'sensoryImmediate', ['pass', 'fail'] as const))
  const [sensory3hr, setSensory3hr] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'sensory3hr', ['pass', 'fail'] as const))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const [notes, setNotes] = useState<string>(priorStr(prior, 'notes'))

  const num = (x: number | '') => x === '' ? null : Number(x)
  const submit = () => {
    onSubmit({
      moisture: num(moisture), ash: num(ash), gluten: num(gluten),
      psd, sensoryImmediate, sensory3hr, result, notes: notes.trim(), method: 'moisture_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="grid grid-cols-3 gap-2">
        <NumberField label="Moisture %" value={moisture} onChange={setMoisture} placeholder="12.0" step="0.1" />
        <NumberField label="Ash %" value={ash} onChange={setAsh} placeholder="0.6" step="0.01" />
        <NumberField label="Gluten %" value={gluten} onChange={setGluten} placeholder="9.0" step="0.1" />
      </div>
      <div><p className="text-xs text-gray-600 mb-1">PSD (within set spec)</p><PassFailToggle value={psd} onChange={setPsd} /></div>
      <div><p className="text-xs text-gray-600 mb-1">Sensory — immediate</p><PassFailToggle value={sensoryImmediate} onChange={setSensoryImmediate} passLabel="✓ OK" failLabel="✕ Off" /></div>
      <div><p className="text-xs text-gray-600 mb-1">Sensory — after 3 hrs</p><PassFailToggle value={sensory3hr} onChange={setSensory3hr} passLabel="✓ OK" failLabel="✕ Off" /></div>
      <label className="block text-xs text-gray-600">Notes (optional)
        <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="border-t pt-2">
        <p className="text-xs font-medium text-gray-600 mb-1">Overall result (advisory)</p>
        <PassFailToggle value={result} onChange={setResult} />
      </div>
      {result === 'fail' && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">Recorded as a concern and flagged for review — not blocked.</p>}
      <button onClick={submit} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
