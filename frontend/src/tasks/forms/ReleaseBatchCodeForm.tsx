import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr, priorNum } from './prior'

// QM assigns + releases the batch code (not system-generated) and enters the label fields
// printed alongside it — manufacturing date, expiry date, MRP. Releasing records them on the
// job; the packer batch-coding track depends on this task.
const dateOnly = (d?: string) => (d ? new Date(d).toISOString().slice(0, 10) : '')
const today = new Date().toISOString().slice(0, 10)

export default function ReleaseBatchCodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const bag = priorBag(task)
  const job = task.jobId
  const [batchCode, setBatchCode] = useState(priorStr(bag, 'batchCode'))
  const [mfgDate, setMfgDate] = useState(priorStr(bag, 'mfgDate') || dateOnly(job?.mfgDate) || today)
  const [expiryDate, setExpiryDate] = useState(priorStr(bag, 'expiryDate') || dateOnly(job?.expiryDate))
  const [mrp, setMrp] = useState<number | ''>(priorNum(bag, 'mrp'))

  const expiryBad = !!mfgDate && !!expiryDate && expiryDate <= mfgDate
  const ready = !!batchCode.trim() && !!mfgDate && !!expiryDate && mrp !== '' && !expiryBad

  const submit = () => {
    if (!ready) return
    onSubmit({ batchCode: batchCode.trim(), mfgDate, expiryDate, mrp: Number(mrp), method: 'release_batch_code' })
  }

  const inp = 'mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
        These are printed on the pack with the batch code. Packer batch-coding stays locked until you release.
      </p>
      <label className="block text-xs font-medium text-gray-600">Batch code (you assign)
        <input value={batchCode} onChange={e => setBatchCode(e.target.value)} placeholder="e.g. RG-260615" className={inp} />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs font-medium text-gray-600">Manufacturing date
          <input type="date" value={mfgDate} onChange={e => setMfgDate(e.target.value)} className={inp} />
        </label>
        <label className="block text-xs font-medium text-gray-600">Expiry date
          <input type="date" value={expiryDate} min={mfgDate || undefined} onChange={e => setExpiryDate(e.target.value)} className={inp} />
        </label>
      </div>
      {expiryBad && <p className="text-xs text-red-600">Expiry must be after the manufacturing date.</p>}
      <label className="block text-xs font-medium text-gray-600">MRP (₹)
        <input type="number" step="0.01" min="0" value={mrp}
          onChange={e => setMrp(e.target.value === '' ? '' : Number(e.target.value))} placeholder="e.g. 199" className={inp} />
      </label>
      <button onClick={submit} disabled={loading || !ready}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Release Batch Code'}
      </button>
    </div>
  )
}
