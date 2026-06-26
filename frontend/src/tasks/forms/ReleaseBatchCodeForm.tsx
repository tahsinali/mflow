import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr, priorNum } from './prior'

// QM assigns + releases the batch code (not system-generated) and enters the label fields
// printed alongside it — packing date, shelf life (days), MRP. Expiry is DERIVED
// (packing date + shelf life), shown read-only. Releasing records them on the job; the packer
// batch-coding track depends on this task.
const dateOnly = (d?: string) => (d ? new Date(d).toISOString().slice(0, 10) : '')
const today = new Date().toISOString().slice(0, 10)

// Add days in UTC (TZ-independent; matches the backend's authoritative derivation in taskEngine).
const addDays = (iso: string, days: number): string => {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
const prettyDate = (iso: string) =>
  new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })

export default function ReleaseBatchCodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const bag = priorBag(task)
  const job = task.jobId
  const [batchCode, setBatchCode] = useState(priorStr(bag, 'batchCode'))
  const [packingDate, setPackingDate] = useState(priorStr(bag, 'packingDate') || dateOnly(job?.packingDate) || today)
  const [shelfLifeDays, setShelfLifeDays] = useState<number | ''>(priorNum(bag, 'shelfLifeDays') || (job?.shelfLifeDays ?? ''))
  // #13: pre-fill MRP from the per-SKU price master (job.skuMrp, joined in /tasks/my) so QM doesn't
  // re-type it; falls back to a prior edited value or the job's own mrp. Editable for one-off overrides.
  const [mrp, setMrp] = useState<number | ''>(priorNum(bag, 'mrp') || (job?.skuMrp ?? job?.mrp ?? ''))

  const expiryDate = packingDate && shelfLifeDays !== '' && shelfLifeDays > 0
    ? addDays(packingDate, Number(shelfLifeDays)) : ''
  const ready = !!batchCode.trim() && !!packingDate
    && shelfLifeDays !== '' && shelfLifeDays > 0 && mrp !== ''

  const submit = () => {
    if (!ready) return
    onSubmit({
      batchCode: batchCode.trim(), packingDate,
      shelfLifeDays: Number(shelfLifeDays), mrp: Number(mrp), method: 'release_batch_code',
    })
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
        <label className="block text-xs font-medium text-gray-600">Packing date
          <input type="date" value={packingDate} onChange={e => setPackingDate(e.target.value)} className={inp} />
        </label>
        <label className="block text-xs font-medium text-gray-600">Shelf life (days)
          <input type="number" step="1" min="1" value={shelfLifeDays}
            onChange={e => setShelfLifeDays(e.target.value === '' ? '' : Math.floor(Number(e.target.value)))}
            placeholder="e.g. 180" className={inp} />
        </label>
      </div>
      <div className="text-xs bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 flex justify-between">
        <span className="text-gray-500">Expiry date (auto)</span>
        <span className="font-medium text-gray-800">{expiryDate ? prettyDate(expiryDate) : '—'}</span>
      </div>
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
