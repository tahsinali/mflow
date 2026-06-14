import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LogChokerForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const priorGrain = priorNum(prior, 'grainKg')
  const [flourKg, setFlourKg] = useState<number>(typeof prior.flourKg === 'number' ? prior.flourKg : 0)
  const [grainKg, setGrainKg] = useState<number | ''>(priorGrain !== '' ? priorGrain : priorNum(prior, 'inputKg'))
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg'))

  useEffect(() => {
    if (!jobId) return
    // Sieved flour = total sub-lot drums × kg/drum (Label Flour Drums stage removed).
    Promise.all([
      productKey
        ? apiGet<{ kgPerDrum?: number }>(`/product-config/${productKey}`).then(c => c.kgPerDrum ?? 0).catch(() => 0)
        : Promise.resolve(0),
      apiGet<{ drumCount: number }[]>(`/sublots?jobId=${jobId}`).then(ls => ls.reduce((s, l) => s + l.drumCount, 0)).catch(() => 0),
    ]).then(([kgPerDrum, totalDrums]) => {
      if (kgPerDrum > 0) setFlourKg(totalDrums * kgPerDrum)
    })
    // Grain = miller hopper input.
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${jobId}`)
      .then(tasks => {
        const hopperT = tasks.find(t => t.taskType === 'miller_log_hopper_input')
        if (typeof hopperT?.completionData?.totalKg === 'number') setGrainKg(prev => prev === '' ? (hopperT.completionData!.totalKg as number) : prev)
      }).catch(() => {})
  }, [jobId, productKey])

  const grain = grainKg === '' ? 0 : Number(grainKg)
  const chK = chokerKg === '' ? 0 : Number(chokerKg)
  const lossKg = grain - flourKg - chK
  const yieldPct = grain > 0 ? (flourKg / grain) * 100 : 0
  const chokerPct = grain > 0 ? (chK / grain) * 100 : 0
  const lossPct = grain > 0 ? (lossKg / grain) * 100 : 0
  const reconciled = grain > 0 && Math.abs(lossPct) <= 1

  const submit = () => {
    if (grainKg === '' || chokerKg === '') return
    onSubmit({
      grainKg: grain, flourKg, chokerKg: chK,
      yieldPct: Number(yieldPct.toFixed(2)), chokerPct: Number(chokerPct.toFixed(2)),
      lossKg: Number(lossKg.toFixed(2)), lossPct: Number(lossPct.toFixed(2)),
      reconciled, method: 'log_choker_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-500">Sieved flour (from sub-lots): <b>{flourKg.toFixed(1)} kg</b></p>
      <label className="block text-xs text-gray-600">Grain input (kg)
        <input type="number" step="0.1" value={grainKg} onChange={e => setGrainKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Choker output (kg)
        <input type="number" step="0.1" value={chokerKg} onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-1 text-sm">
        <div className="flex justify-between"><span className="text-gray-500">Yield (flour ÷ grain)</span><b className="text-gray-900">{yieldPct.toFixed(1)}%</b></div>
        <div className="flex justify-between"><span className="text-gray-500">Choker</span><b className="text-gray-900">{chokerPct.toFixed(1)}%</b></div>
        <div className="flex justify-between"><span className="text-gray-500">Loss (grain − flour − choker)</span><b className="text-gray-900">{lossKg.toFixed(1)} kg · {lossPct.toFixed(1)}%</b></div>
      </div>

      {grain > 0 && (reconciled
        ? <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">✓ Reconciles — flour + choker is within 1% of grain weight.</p>
        : <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">⚠ Does not reconcile — off by {Math.abs(lossPct).toFixed(1)}% ({Math.abs(lossKg).toFixed(1)} kg). Check the weights.</p>
      )}

      <button onClick={submit} disabled={loading || grainKg === '' || chokerKg === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Choker Log'}
      </button>
    </div>
  )
}
