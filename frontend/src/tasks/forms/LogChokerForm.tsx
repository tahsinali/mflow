import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LogChokerForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [flourKg, setFlourKg] = useState<number>(typeof prior.flourKg === 'number' ? prior.flourKg : 0)
  const [inputKg, setInputKg] = useState<number | ''>(priorNum(prior, 'inputKg'))
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg'))

  useEffect(() => {
    if (!task.jobId) return
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${task.jobId._id}`)
      .then(tasks => {
        const drumsT = tasks.find(t => t.taskType === 'siever_label_flour_drums')
        const hopperT = tasks.find(t => t.taskType === 'miller_log_hopper_input')
        if (typeof drumsT?.completionData?.flourKg === 'number') setFlourKg(drumsT.completionData.flourKg as number)
        if (typeof hopperT?.completionData?.totalKg === 'number') setInputKg(prev => prev === '' ? (hopperT.completionData.totalKg as number) : prev)
      }).catch(() => {})
  }, [task.jobId])

  const inK = inputKg === '' ? 0 : Number(inputKg)
  const chK = chokerKg === '' ? 0 : Number(chokerKg)
  const yieldPct = inK > 0 ? ((flourKg + chK) / inK) * 100 : 0

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-500">Flour logged: <b>{flourKg.toFixed(1)} kg</b></p>
      <label className="block text-xs text-gray-600">Miller input (kg)
        <input type="number" step="0.1" value={inputKg} onChange={e => setInputKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Choker output (kg)
        <input type="number" step="0.1" value={chokerKg} onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Yield % = (flour + choker) ÷ input</p>
        <p className={`text-2xl font-bold ${yieldPct > 0 && yieldPct < 80 ? 'text-red-600' : 'text-green-600'}`}>{yieldPct.toFixed(1)}%</p>
      </div>
      <button onClick={() => chokerKg !== '' && inputKg !== '' && onSubmit({ chokerKg: chK, flourKg, inputKg: inK, yieldPct: Number(yieldPct.toFixed(1)), method: 'log_choker_form' })}
        disabled={loading || chokerKg === '' || inputKg === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Choker Log'}
      </button>
    </div>
  )
}
