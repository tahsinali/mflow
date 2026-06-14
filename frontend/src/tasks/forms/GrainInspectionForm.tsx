import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'

type Num = number | ''

export default function GrainInspectionForm({ onSubmit, loading }: TaskFormProps) {
  const [v, setV] = useState<Record<string, Num>>({
    moisture: '', foreignMatter: '', broken: '', liveInsects: '',
    weevilled: '', admixture: '', discoloured: '', bulkDensity: '',
  })
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(null)
  const [result, setResult] = useState<'pass' | 'fail' | null>(null)
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))

  const fields: [string, string][] = [
    ['moisture', 'Moisture %'], ['foreignMatter', 'Foreign matter %'],
    ['broken', 'Broken / damaged %'], ['liveInsects', 'Live insects (count)'],
    ['weevilled', 'Weevilled %'], ['admixture', 'Admixture %'],
    ['discoloured', 'Discoloured %'], ['bulkDensity', 'Bulk density (kg/L)'],
  ]

  const submit = () => {
    if (!result) return
    const nums = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val === '' ? null : val]))
    onSubmit({ ...nums, odour, result, method: 'grain_inspection_form' })
  }

  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white' : 'bg-green-600 text-white') : ''}`

  return (
    <div className="space-y-3 mt-2">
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
