import { useState } from 'react'
import type { TaskFormProps } from '../types'

// Outsourced inbound: log the vendor delivery of ready-to-pack flour. receivedKg feeds the
// intermediate-goods stock (tagged outsourced). Soft-warns if it's below the order's flour target.
export default function ReceiveGoodsForm({ task, onSubmit, loading }: TaskFormProps) {
  const [vendor, setVendor] = useState('')
  const [receivedKg, setReceivedKg] = useState('')
  const [vendorLot, setVendorLot] = useState('')
  const [notes, setNotes] = useState('')

  const kg = Number(receivedKg)
  const target = task.jobId?.qty
  const short = Number.isFinite(kg) && kg > 0 && target != null && kg < target
  const valid = vendor.trim().length > 0 && Number.isFinite(kg) && kg > 0

  const submit = () => onSubmit({ vendor: vendor.trim(), receivedKg: kg, vendorLot: vendorLot.trim(), notes: notes.trim() })

  return (
    <div className="space-y-2">
      <input value={vendor} onChange={e => setVendor(e.target.value)} placeholder="Vendor / mill name"
        className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      <div className="flex gap-2">
        <input type="number" value={receivedKg} onChange={e => setReceivedKg(e.target.value)} placeholder="Received (kg)"
          className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm" inputMode="decimal" />
        <input value={vendorLot} onChange={e => setVendorLot(e.target.value)} placeholder="Vendor lot / batch ref"
          className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </div>
      <textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder="Notes (optional)"
        className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" rows={2} />
      {short && <p className="text-xs text-amber-700">⚠ {Math.round(kg)} kg is below the {target} kg this order needs — may run short at packing.</p>}
      <button onClick={submit} disabled={loading || !valid}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">Log receipt</button>
    </div>
  )
}
