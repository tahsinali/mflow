import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorNum, priorStr } from './prior'

export default function ReceiveGrainForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [quantityKg, setQuantityKg] = useState<number | ''>(priorNum(prior, 'quantityKg'))
  const [supplier, setSupplier] = useState(priorStr(prior, 'supplier'))
  const [lotNumber, setLotNumber] = useState(priorStr(prior, 'lotNumber'))
  const [deliveryRef, setDeliveryRef] = useState(priorStr(prior, 'deliveryRef'))

  const canSubmit = quantityKg !== '' && Number(quantityKg) > 0 && supplier.trim() !== '' && lotNumber.trim() !== ''

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      quantityKg: Number(quantityKg), supplier: supplier.trim(),
      lotNumber: lotNumber.trim(), deliveryRef: deliveryRef.trim(),
      method: 'receive_grain_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <label className="block text-xs text-gray-600">Quantity received (kg)
        <input type="number" step="0.1" min="0" value={quantityKg}
          onChange={e => setQuantityKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Supplier / source
        <input value={supplier} onChange={e => setSupplier(e.target.value)}
          placeholder="e.g. ABC Traders" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Grain lot / batch #
        <input value={lotNumber} onChange={e => setLotNumber(e.target.value)}
          placeholder="for traceability" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Delivery reference (optional)
        <input value={deliveryRef} onChange={e => setDeliveryRef(e.target.value)}
          placeholder="truck / invoice / DO no." className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Grain Receipt'}
      </button>
    </div>
  )
}
