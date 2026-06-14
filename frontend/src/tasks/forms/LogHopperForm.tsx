import { useState } from 'react'
import type { TaskFormProps } from '../types'

export default function LogHopperForm({ onSubmit, loading }: TaskFormProps) {
  const [totalKg, setTotalKg] = useState<number | ''>('')

  return (
    <div className="space-y-3 mt-2">
      <label className="block text-xs text-gray-600">Total hopper input (kg)
        <input type="number" step="0.1" value={totalKg} onChange={e => setTotalKg(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="grain loaded into hopper" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <p className="text-xs text-gray-400">Used downstream to compute sieving yield %.</p>
      <button onClick={() => totalKg !== '' && totalKg > 0 && onSubmit({ totalKg: Number(totalKg), method: 'log_hopper_form' })}
        disabled={loading || totalKg === '' || totalKg <= 0}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Hopper Input'}
      </button>
    </div>
  )
}
