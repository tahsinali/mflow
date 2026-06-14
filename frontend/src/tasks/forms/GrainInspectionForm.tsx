import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import { apiGet } from '../../api/client'
import { priorBag, priorNum, priorEnum } from './prior'

type Num = number | ''
const NUM_KEYS = ['moisture', 'foreignMatter', 'broken', 'liveInsects', 'weevilled', 'admixture', 'discoloured', 'bulkDensity'] as const

interface Receipt { quantityKg?: number; supplier?: string; lotNumber?: string; deliveryRef?: string }

export default function GrainInspectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [v, setV] = useState<Record<string, Num>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, priorNum(prior, k)])) as Record<string, Num>)
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(priorEnum(prior, 'odour', ['normal', 'musty'] as const))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))

  useEffect(() => {
    if (!task.jobId) return
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${task.jobId._id}`)
      .then(tasks => {
        const recv = tasks.find(t => t.taskType === 'inv_receive_grain')
        if (recv?.completionData && recv.completionData.method === 'receive_grain_form') setReceipt(recv.completionData as Receipt)
      }).catch(() => {})
  }, [task.jobId])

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
      {receipt && (
        <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs text-gray-600 space-y-0.5">
          <p className="font-medium text-gray-700">Grain received</p>
          {typeof receipt.quantityKg === 'number' && <p>Quantity: <b className="text-gray-800">{receipt.quantityKg} kg</b></p>}
          {receipt.supplier && <p>Supplier: {receipt.supplier}</p>}
          {receipt.lotNumber && <p>Lot #: {receipt.lotNumber}</p>}
          {receipt.deliveryRef && <p>Delivery: {receipt.deliveryRef}</p>}
        </div>
      )}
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
