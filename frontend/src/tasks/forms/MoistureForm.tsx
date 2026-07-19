import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { apiGet } from '../../api/client'
import { priorBag, priorNum, priorEnum, priorStr, priorPsdValues } from './prior'

export const SENSORY_NOTES_MAX = 400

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
  // Sensory defaults to OK (clean case) so the QM taps only if it's off; the overall result gate
  // below stays explicit. Marking it Off makes a "pass" require an override note (see needsOverrideNote).
  const [sensory, setSensory] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'sensory', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  // Sensory notes are MANDATORY on every submission — the toggle alone ("OK"/"Off") carries no
  // evidence, and this record is what the traceability report shows an auditor. Capped at
  // SENSORY_NOTES_MAX, re-checked server-side.
  const [sensoryNotes, setSensoryNotes] = useState<string>(priorStr(prior, 'sensoryNotes'))
  const [notes, setNotes] = useState<string>(priorStr(prior, 'notes'))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(c => { if (c.psdSpec) setSpec(c.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, psdValues) : null
  const psdResult = e && e.complete ? e.psdResult : null
  const anyCheckFailing = sensory === 'fail' || psdResult === 'fail'
  const needsOverrideNote = result === 'pass' && anyCheckFailing
  const num = (x: number | '') => x === '' ? null : Number(x)
  const sensoryNotesTrimmed = sensoryNotes.trim()
  const sensoryNotesOk = sensoryNotesTrimmed.length > 0 && sensoryNotesTrimmed.length <= SENSORY_NOTES_MAX
  const canSubmit = result !== null && sensoryNotesOk && (!needsOverrideNote || notes.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      moisture: num(moisture), ash: num(ash), gluten: num(gluten),
      psd: e ? { fractions: e.fractions, totalRecovery: e.totalRecovery, psdResult: e.psdResult, complete: e.complete } : null,
      sensory, sensoryNotes: sensoryNotesTrimmed, result, notes: notes.trim(),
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

      <div><p className="text-xs text-gray-600 mb-1">Sensory</p><PassFailToggle value={sensory} onChange={setSensory} passLabel="✓ OK" failLabel="✕ Off" /></div>

      <label className="block text-xs text-gray-600">Sensory notes (required)
        <textarea value={sensoryNotes} onChange={ev => setSensoryNotes(ev.target.value.slice(0, SENSORY_NOTES_MAX))}
          rows={2} maxLength={SENSORY_NOTES_MAX}
          placeholder="Colour, aroma, texture, any off-notes — appears on the traceability report."
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <span className={`block text-right text-[11px] mt-0.5 ${sensoryNotes.length >= SENSORY_NOTES_MAX ? 'text-amber-700' : 'text-gray-400'}`}>
          {sensoryNotes.length}/{SENSORY_NOTES_MAX}
        </span>
      </label>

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
      {!sensoryNotesOk && <p className="text-xs text-amber-700">Sensory notes are required — they're printed on the traceability report.</p>}

      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
