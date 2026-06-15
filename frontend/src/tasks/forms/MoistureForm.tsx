import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { apiGet } from '../../api/client'
import { priorBag, priorNum, priorEnum, priorStr, priorPsdValues } from './prior'

// Intermediate Goods Quality Check (post-sieving): moisture, ash, gluten, detailed PSD, sensory
// (immediate + 3 hrs), notes. Overall Fail is a HARD stop (qc_hold). An overall Pass while
// individual checks are failing requires a note (override justification).
export default function MoistureForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const productKey = task.jobId?.grainVariety ?? ''
  const [moisture, setMoisture] = useState<number | ''>(priorNum(prior, 'moisture'))
  const [ash, setAsh] = useState<number | ''>(priorNum(prior, 'ash'))
  const [gluten, setGluten] = useState<number | ''>(priorNum(prior, 'gluten'))
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [psdValues, setPsdValues] = useState<PsdValues>(priorPsdValues(prior))
  const [sensoryImmediate, setSensoryImmediate] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'sensoryImmediate', ['pass', 'fail'] as const))
  const [sensory3hr, setSensory3hr] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'sensory3hr', ['pass', 'fail'] as const))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const [notes, setNotes] = useState<string>(priorStr(prior, 'notes'))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(c => { if (c.psdSpec) setSpec(c.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, psdValues) : null
  const psdResult = e && e.complete ? e.psdResult : null
  const anyCheckFailing = sensoryImmediate === 'fail' || sensory3hr === 'fail' || psdResult === 'fail'
  const needsOverrideNote = result === 'pass' && anyCheckFailing
  const num = (x: number | '') => x === '' ? null : Number(x)
  const canSubmit = result !== null && (!needsOverrideNote || notes.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      moisture: num(moisture), ash: num(ash), gluten: num(gluten),
      psd: e ? { fractions: e.fractions, totalRecovery: e.totalRecovery, psdResult: e.psdResult, complete: e.complete } : null,
      sensoryImmediate, sensory3hr, result, notes: notes.trim(),
      overrodeFailingChecks: needsOverrideNote, method: 'moisture_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="grid grid-cols-3 gap-2">
        <NumberField label="Moisture %" value={moisture} onChange={setMoisture} placeholder="12.0" step="0.1" />
        <NumberField label="Ash %" value={ash} onChange={setAsh} placeholder="0.6" step="0.01" />
        <NumberField label="Gluten %" value={gluten} onChange={setGluten} placeholder="9.0" step="0.1" />
      </div>

      <div>
        <p className="text-xs font-medium text-gray-600 mb-1">PSD (detailed)</p>
        {spec
          ? <PSDTable spec={spec} values={psdValues} onChange={setPsdValues} />
          : <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-lg p-2">PSD spec not configured for this product — set it in Product Config to record detailed PSD.</p>}
        {psdResult && <p className={`text-xs mt-1 ${psdResult === 'fail' ? 'text-red-600' : 'text-green-700'}`}>PSD result: {psdResult.toUpperCase()}{e && e.recoveryWarning ? ` · ${e.recoveryWarning}` : ''}</p>}
      </div>

      <div><p className="text-xs text-gray-600 mb-1">Sensory — immediate</p><PassFailToggle value={sensoryImmediate} onChange={setSensoryImmediate} passLabel="✓ OK" failLabel="✕ Off" /></div>
      <div><p className="text-xs text-gray-600 mb-1">Sensory — after 3 hrs</p><PassFailToggle value={sensory3hr} onChange={setSensory3hr} passLabel="✓ OK" failLabel="✕ Off" /></div>

      <label className="block text-xs text-gray-600">{needsOverrideNote ? 'Reason for passing despite failing checks (required)' : 'Notes (optional)'}
        <textarea value={notes} onChange={ev => setNotes(ev.target.value)} rows={2}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>

      <div className="border-t pt-2">
        <p className="text-xs font-medium text-gray-600 mb-1">Overall result</p>
        <PassFailToggle value={result} onChange={setResult} />
      </div>
      {result === 'fail' && <p className="text-xs text-red-600">Submitting a fail will quarantine the lot (qc_hold) and halt the chain.</p>}
      {needsOverrideNote && <p className="text-xs text-amber-700">Some checks are failing but you're passing — a note explaining why is required.</p>}

      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
