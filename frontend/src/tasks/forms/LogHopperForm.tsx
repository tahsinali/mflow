import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorNum } from './prior'

export default function LogHopperForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const job = task.jobId
  const target = typeof job?.qty === 'number' ? job.qty : null
  const grainToTake = target != null ? Math.ceil(target * 1.05) : null
  const [sacks, setSacks] = useState<number | ''>(priorNum(prior, 'sacks'))
  const [kgPerSack, setKgPerSack] = useState<number | ''>(priorNum(prior, 'kgPerSack', 30))

  const totalKg = (sacks === '' ? 0 : Number(sacks)) * (kgPerSack === '' ? 0 : Number(kgPerSack))
  const canSubmit = sacks !== '' && Number(sacks) > 0 && kgPerSack !== '' && Number(kgPerSack) > 0

  return (
    <div className="space-y-3 mt-2">
      {grainToTake != null && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-800">
          Produce <b>{target} {job?.unit ?? 'kg'} {job?.product}</b> → take <b>≈ {grainToTake} kg grain</b> (target × 1.05)
        </div>
      )}
      <label className="block text-xs text-gray-600">Number of grain sacks
        <input type="number" step="1" min="0" value={sacks}
          onChange={e => setSacks(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="sacks loaded into hopper" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Kg per sack
        <input type="number" step="0.1" min="0" value={kgPerSack}
          onChange={e => setKgPerSack(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Total hopper input</p>
        <p className="text-2xl font-bold text-green-600">{totalKg.toFixed(1)} kg</p>
      </div>
      <p className="text-xs text-gray-400">Used downstream to compute sieving yield %.</p>
      <button onClick={() => canSubmit && onSubmit({ sacks: Number(sacks), kgPerSack: Number(kgPerSack), totalKg, method: 'log_hopper_form' })}
        disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Hopper Input'}
      </button>
    </div>
  )
}
