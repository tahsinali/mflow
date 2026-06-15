import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LogChokerForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [flourKg, setFlourKg] = useState<number>(typeof prior.flourKg === 'number' ? prior.flourKg : 0)
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg'))

  useEffect(() => {
    if (!jobId) return
    // Sieved flour = total sub-lot drums × kg/drum (reference only).
    Promise.all([
      productKey
        ? apiGet<{ kgPerDrum?: number }>(`/product-config/${productKey}`).then(c => c.kgPerDrum ?? 0).catch(() => 0)
        : Promise.resolve(0),
      apiGet<{ drumCount: number }[]>(`/sublots?jobId=${jobId}`).then(ls => ls.reduce((s, l) => s + l.drumCount, 0)).catch(() => 0),
    ]).then(([kgPerDrum, totalDrums]) => {
      if (kgPerDrum > 0) setFlourKg(totalDrums * kgPerDrum)
    })
  }, [jobId, productKey])

  const submit = () => {
    if (chokerKg === '') return
    onSubmit({ flourKg, chokerKg: Number(chokerKg), method: 'log_choker_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-500">Sieved flour (from sub-lots): <b>{flourKg.toFixed(1)} kg</b></p>
      <label className="block text-xs text-gray-600">Choker / byproduct collected (kg)
        <input type="number" step="0.1" value={chokerKg} onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <p className="text-[11px] text-gray-400">Just log the choker collected — loss/yield reconciliation is reviewed later by the ops manager.</p>
      <button onClick={submit} disabled={loading || chokerKg === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Choker Log'}
      </button>
    </div>
  )
}
