import { useState } from 'react'
import type { TaskFormProps } from '../types'

// Outsourced inbound QC: QM accepts/rejects the received flour. A reject (result:'fail') quarantines
// the job (qc_hold) via the gating path, same as the other quality gates.
export default function IncomingGoodsCheckForm({ onSubmit, loading }: TaskFormProps) {
  const [result, setResult] = useState<'pass' | 'fail'>('pass')
  const [moisture, setMoisture] = useState('')
  const [notes, setNotes] = useState('')

  const submit = () => onSubmit({
    result,
    moisture: moisture === '' ? undefined : Number(moisture),
    notes: notes.trim(),
  })

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <button onClick={() => setResult('pass')}
          className={`rounded-lg py-2 text-sm font-medium border ${result === 'pass' ? 'bg-good-soft border-good text-good' : 'bg-surface border-line text-ink-soft'}`}>Accept</button>
        <button onClick={() => setResult('fail')}
          className={`rounded-lg py-2 text-sm font-medium border ${result === 'fail' ? 'bg-bad-soft border-bad text-bad' : 'bg-surface border-line text-ink-soft'}`}>Reject (hold)</button>
      </div>
      <input type="number" value={moisture} onChange={e => setMoisture(e.target.value)} placeholder="Moisture % (optional)"
        className="w-full border border-line rounded-lg px-3 py-2 text-sm" inputMode="decimal" />
      <textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder={result === 'fail' ? 'Reason for hold' : 'Notes (optional)'}
        className="w-full border border-line rounded-lg px-3 py-2 text-sm" rows={2} />
      <button onClick={submit} disabled={loading}
        className={`w-full text-white rounded-lg py-2.5 font-medium disabled:opacity-50 ${result === 'fail' ? 'bg-bad' : 'bg-good'}`}>
        {result === 'fail' ? 'Reject & hold job' : 'Accept goods'}</button>
    </div>
  )
}
