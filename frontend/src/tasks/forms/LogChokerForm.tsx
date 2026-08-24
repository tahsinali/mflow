import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LogChokerForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const jobId = task.jobId?._id ?? ''
  const [flourKg, setFlourKg] = useState<number>(typeof prior.flourKg === 'number' ? prior.flourKg : 0)
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg'))

  useEffect(() => {
    if (!jobId) return
    // Sieved flour = total sub-lot kg (reference only).
    apiGet<{ kg?: number }[]>(`/sublots?jobId=${jobId}`)
      .then(ls => setFlourKg(ls.reduce((s, l) => s + (l.kg ?? 0), 0)))
      .catch(() => {})
  }, [jobId])

  const submit = () => {
    if (chokerKg === '') return
    onSubmit({ flourKg, chokerKg: Number(chokerKg), method: 'log_choker_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-ink-soft">Sieved flour (from sub-lots): <b>{flourKg.toFixed(1)} kg</b></p>
      <label className="block text-xs text-ink-soft">Choker / byproduct collected (kg)
        <input type="number" step="0.1" value={chokerKg} onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
      </label>
      <p className="text-[11px] text-ink-faint">Just log the choker collected — loss/yield reconciliation is reviewed later by the ops manager.</p>
      <button onClick={submit} disabled={loading || chokerKg === ''}
        className="w-full bg-good text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Choker Log'}
      </button>
    </div>
  )
}
