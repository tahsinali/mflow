import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LabelDrumsForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const productKey = task.jobId?.grainVariety ?? ''
  const productName = task.jobId?.product ?? 'this product'
  const [kgPerDrum, setKgPerDrum] = useState<number | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [drums, setDrums] = useState<number>(typeof prior.fullDrums === 'number' ? prior.fullDrums : 0)
  const [partial, setPartial] = useState<number | ''>(priorNum(prior, 'partialFraction', 0))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ kgPerDrum: number }>(`/product-config/${productKey}`)
      .then(cfg => { setKgPerDrum(cfg.kgPerDrum); setState('ready') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading config…</p>
  if (state === 'unset') return (
    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-600">
      ⚠ kg/drum not set for {productName}. Weigh a full drum of {productName} flour and ask your manager to configure it.
    </div>
  )

  const flourKg = (drums + (partial === '' ? 0 : Number(partial))) * (kgPerDrum ?? 0)
  return (
    <div className="space-y-3 mt-2">
      <div className="flex items-center justify-between">
        <span className="text-sm text-gray-600">Full drums</span>
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => setDrums(d => Math.max(0, d - 1))} className="w-9 h-9 rounded-lg bg-gray-200 text-lg font-bold">−</button>
          <span className="text-xl font-bold w-8 text-center">{drums}</span>
          <button type="button" onClick={() => setDrums(d => d + 1)} className="w-9 h-9 rounded-lg bg-blue-600 text-white text-lg font-bold">+</button>
        </div>
      </div>
      <label className="block text-xs text-gray-600">Partial last drum (0–1)
        <input type="number" step="0.05" min="0" max="1" value={partial}
          onChange={e => setPartial(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Calculated flour ({productName} · {kgPerDrum} kg/drum)</p>
        <p className="text-2xl font-bold text-green-600">{flourKg.toFixed(1)} kg</p>
      </div>
      <button onClick={() => onSubmit({ fullDrums: drums, partialFraction: partial === '' ? 0 : Number(partial), kgPerDrum, flourKg, method: 'label_drums_form' })}
        disabled={loading} className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Drums'}
      </button>
    </div>
  )
}
