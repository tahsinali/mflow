import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr } from './prior'

const NOT_DONE_REASONS = [
  'Not required — same grain will be milled next',
  'Not done — other issue',
]

export default function MillPostCleanForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const initMode: 'done' | 'not_done' | null = prior.done === true ? 'done' : prior.done === false ? 'not_done' : null
  const [mode, setMode] = useState<'done' | 'not_done' | null>(initMode)
  const [reason, setReason] = useState(priorStr(prior, 'reason'))

  const canSubmit = mode === 'done' || (mode === 'not_done' && reason !== '')

  const submit = () => {
    if (!canSubmit) return
    if (mode === 'done') onSubmit({ done: true, method: 'mill_post_clean_form' })
    else onSubmit({ done: false, reason, method: 'mill_post_clean_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-600">Post-run mill clean</p>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => setMode('done')}
          className={`rounded-lg py-2 text-sm border ${mode === 'done' ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>✓ Cleaned</button>
        <button type="button" onClick={() => setMode('not_done')}
          className={`rounded-lg py-2 text-sm border ${mode === 'not_done' ? 'bg-amber-600 text-white border-amber-600' : 'border-gray-200'}`}>Not done</button>
      </div>
      {mode === 'not_done' && (
        <label className="block text-xs text-gray-600">Reason (required)
          <select value={reason} onChange={e => setReason(e.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">Select a reason…</option>
            {NOT_DONE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save'}
      </button>
    </div>
  )
}
