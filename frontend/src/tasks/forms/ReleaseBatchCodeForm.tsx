import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr, priorNum } from './prior'
import { apiGet } from '../../api/client'

// QM releases the batch code and the label fields printed alongside it — packing date, shelf life
// (days), MRP. Expiry is DERIVED (packing date + shelf life), read-only. The batch code is now
// AUTO-SUGGESTED per the client's format (Mill Story = product code + MILLING date, editable here by
// the QM; NOICE = manual for now) but always editable. Releasing records them on the job.
const dateOnly = (d?: string) => (d ? new Date(d).toISOString().slice(0, 10) : '')
const today = new Date().toISOString().slice(0, 10)

const addDays = (iso: string, days: number): string => {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
const prettyDate = (iso: string) =>
  new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })

interface Suggestion { format: 'millstory' | 'noice'; dateBasis: 'milling' | 'packing'; defaultDate: string | null; code: string | null; reason: string | null }

export default function ReleaseBatchCodeForm({ task, onSubmit, loading }: TaskFormProps) {
  const bag = priorBag(task)
  const job = task.jobId
  const jobId = job?._id ?? ''
  const [batchCode, setBatchCode] = useState(priorStr(bag, 'batchCode'))
  const [packingDate, setPackingDate] = useState(priorStr(bag, 'packingDate') || dateOnly(job?.packingDate) || today)
  const [shelfLifeDays, setShelfLifeDays] = useState<number | ''>(priorNum(bag, 'shelfLifeDays') || (job?.shelfLifeDays ?? ''))
  const [mrp, setMrp] = useState<number | ''>(priorNum(bag, 'mrp') || (job?.skuMrp ?? job?.mrp ?? ''))

  // Auto-suggest wiring: the format + the milling date the Mill Story code composes from. The QM edits
  // the milling date; the code re-composes. Manual edits to the code stop the auto-fill from clobbering.
  const [sugg, setSugg] = useState<Suggestion | null>(null)
  const [millingDate, setMillingDate] = useState('')
  const [codeTouched, setCodeTouched] = useState(!!priorStr(bag, 'batchCode'))

  // Load the suggestion once (also seeds the default milling date).
  useEffect(() => {
    if (!jobId) return
    let alive = true
    apiGet<Suggestion>(`/jobs/${jobId}/batch-suggestion`)
      .then(s => {
        if (!alive) return
        setSugg(s)
        if (s.defaultDate) setMillingDate(s.defaultDate)
        if (s.code && !codeTouched) setBatchCode(s.code)
      })
      .catch(() => { /* non-fatal: QM enters the code manually */ })
    return () => { alive = false }
  }, [jobId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Recompose the Mill Story code when the QM edits the milling date (unless they've hand-edited the code).
  useEffect(() => {
    if (!jobId || sugg?.dateBasis !== 'milling' || !millingDate) return
    let alive = true
    apiGet<Suggestion>(`/jobs/${jobId}/batch-suggestion?date=${encodeURIComponent(millingDate)}`)
      .then(s => { if (alive) { setSugg(s); if (s.code && !codeTouched) setBatchCode(s.code) } })
      .catch(() => { /* keep current */ })
    return () => { alive = false }
  }, [millingDate]) // eslint-disable-line react-hooks/exhaustive-deps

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
  const hint = sugg?.reason === 'product_unmapped' ? 'Product not in the Mill Story code table — enter the batch code manually.'
    : sugg?.reason === 'noice_no_code' ? "Set this SKU's NOICE code in the SKU Catalog to auto-fill — or enter the batch code manually."
    : sugg?.reason === 'no_date' ? 'Set the milling date to auto-fill the batch code.'
    : sugg?.code ? 'Auto-suggested from the milling date — edit if needed.' : ''

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
        These are printed on the pack with the batch code. Packer batch-coding stays locked until you release.
      </p>
      {sugg?.dateBasis === 'milling' && (
        <label className="block text-xs font-medium text-gray-600">Milling date (drives the batch code)
          <input type="date" value={millingDate} onChange={e => setMillingDate(e.target.value)} className={inp} />
        </label>
      )}
      <label className="block text-xs font-medium text-gray-600">Batch code{sugg?.code ? ' (auto-suggested)' : ' (you assign)'}
        <input value={batchCode} onChange={e => { setCodeTouched(true); setBatchCode(e.target.value) }}
          placeholder="e.g. RGI10C6" className={inp} />
      </label>
      {hint && <p className="text-[11px] text-gray-500 -mt-1">{hint}</p>}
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
