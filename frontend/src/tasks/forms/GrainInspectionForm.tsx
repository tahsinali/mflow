import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import { priorBag, priorNum, priorEnum } from './prior'

type Num = number | ''
const NUM_KEYS = ['moisture', 'foreignMatter', 'broken', 'liveInsects', 'weevilled', 'admixture', 'discoloured', 'bulkDensity'] as const

// Qualitative sensory / visual checks (present vs none).
const SENSORY: [string, string][] = [
  ['mold', 'Visible mold'], ['weevils', 'Weevils'], ['infestation', 'Infestation'],
  ['chalkage', 'Chalkage'], ['brokenKernels', 'Broken kernels'], ['tunneling', 'Excessive tunneling'],
]

export default function GrainInspectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [v, setV] = useState<Record<string, Num>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, priorNum(prior, k)])) as Record<string, Num>)
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(priorEnum(prior, 'odour', ['normal', 'musty'] as const))
  const priorSensory = (prior.sensory ?? {}) as Record<string, unknown>
  const [sensory, setSensory] = useState<Record<string, boolean | null>>(() =>
    Object.fromEntries(SENSORY.map(([k]) => [k, typeof priorSensory[k] === 'boolean' ? priorSensory[k] as boolean : null])))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))
  const setSens = (k: string, val: boolean) => setSensory(prev => ({ ...prev, [k]: val }))

  const fields: [string, string][] = [
    ['moisture', 'Moisture %'], ['foreignMatter', 'Foreign matter %'],
    ['broken', 'Broken / damaged %'], ['liveInsects', 'Live insects (count)'],
    ['weevilled', 'Weevilled %'], ['admixture', 'Admixture %'],
    ['discoloured', 'Discoloured %'], ['bulkDensity', 'Bulk density (kg/L)'],
  ]

  const submit = () => {
    if (!result) return
    const nums = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val === '' ? null : val]))
    onSubmit({ ...nums, odour, sensory, result, method: 'grain_inspection_form' })
  }

  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white' : 'bg-green-600 text-white') : ''}`

  return (
    <div className="space-y-3 mt-2">
      <div>
        <p className="text-xs text-gray-600 mb-1">Sensory / visual checks</p>
        <div className="space-y-1.5">
          {SENSORY.map(([k, label]) => (
            <div key={k} className="flex items-center justify-between gap-2">
              <span className="text-sm text-gray-700">{label}</span>
              <div className="grid grid-cols-2 gap-1 w-36 shrink-0">
                <button type="button" onClick={() => setSens(k, false)}
                  className={`border rounded-lg py-1 text-xs ${sensory[k] === false ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>None</button>
                <button type="button" onClick={() => setSens(k, true)}
                  className={`border rounded-lg py-1 text-xs ${sensory[k] === true ? 'bg-red-600 text-white border-red-600' : 'border-gray-200'}`}>Present</button>
              </div>
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs font-medium text-gray-500">Record values — you decide the overall result</p>
      <div className="grid grid-cols-2 gap-2">
        {fields.map(([k, label]) => (
          <NumberField key={k} label={label} value={v[k]} onChange={set(k)} />
        ))}
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Odour</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOdour('normal')} className={seg(odour === 'normal')}>Normal</button>
          <button type="button" onClick={() => setOdour('musty')} className={seg(odour === 'musty', true)}>Musty</button>
        </div>
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Overall result</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setResult('pass')} className={seg(result === 'pass')}>✓ Pass</button>
          <button type="button" onClick={() => setResult('fail')} className={seg(result === 'fail', true)}>✕ Reject</button>
        </div>
      </div>
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold) and halt the chain.</p>}
      <button onClick={submit} disabled={loading || !result}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Inspection'}
      </button>
    </div>
  )
}
