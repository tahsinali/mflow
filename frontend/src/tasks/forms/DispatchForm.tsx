import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost } from '../../api/client'

interface Driver { _id: string; name: string; phone: string }
interface Truck { _id: string; plate: string; insuranceNo?: string }

// Dispatch (packer or dispatcher). Pick a saved driver/truck from the registry or enter
// a new one (auto-saved). FG totals come from the cartoning rollup on the job.
export default function DispatchForm({ task, onSubmit, loading }: TaskFormProps) {
  const job = task.jobId
  const [drivers, setDrivers] = useState<Driver[]>([])
  const [trucks, setTrucks] = useState<Truck[]>([])
  const [driverId, setDriverId] = useState('')
  const [truckId, setTruckId] = useState('')
  const [newDriver, setNewDriver] = useState({ name: '', phone: '' })
  const [newTruck, setNewTruck] = useState({ plate: '', insuranceNo: '' })
  const [receiverPhone, setReceiverPhone] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    apiGet<Driver[]>('/drivers').then(setDrivers).catch(() => {})
    apiGet<Truck[]>('/trucks').then(setTrucks).catch(() => {})
  }, [])

  const driverOk = driverId === 'new' ? !!(newDriver.name.trim() && newDriver.phone.trim()) : !!driverId
  const truckOk = truckId === 'new' ? !!newTruck.plate.trim() : !!truckId
  const canSubmit = driverOk && truckOk && !!receiverPhone.trim()

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      let driver = drivers.find(d => d._id === driverId)
      if (driverId === 'new') driver = await apiPost<Driver>('/drivers', { name: newDriver.name.trim(), phone: newDriver.phone.trim() })
      let truck = trucks.find(t => t._id === truckId)
      if (truckId === 'new') truck = await apiPost<Truck>('/trucks', { plate: newTruck.plate.trim(), insuranceNo: newTruck.insuranceNo.trim() })
      if (!driver || !truck) { setBusy(false); return }
      onSubmit({
        driverName: driver.name, driverPhone: driver.phone,
        truckPlate: truck.plate, insuranceNo: truck.insuranceNo ?? '',
        receiverPhone: receiverPhone.trim(),
        packedUnits: job?.packedUnits, cartonCount: job?.cartonCount, packedTotalKg: job?.packedTotalKg,
        method: 'dispatch',
      })
    } catch (e) { console.error(e); setBusy(false) }
  }

  const sel = 'mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white'
  const inp = 'border border-gray-200 rounded-lg px-3 py-2 text-sm'

  return (
    <div className="space-y-3 mt-2">
      <div className="bg-white rounded-lg p-3 shadow-sm grid grid-cols-3 gap-2 text-center">
        <div><p className="text-[10px] text-gray-400 uppercase">Cartons</p><p className="text-sm font-semibold text-gray-900">{job?.cartonCount ?? '—'}</p></div>
        <div><p className="text-[10px] text-gray-400 uppercase">Units</p><p className="text-sm font-semibold text-gray-900">{job?.packedUnits ?? '—'}</p></div>
        <div><p className="text-[10px] text-gray-400 uppercase">Weight</p><p className="text-sm font-semibold text-gray-900">{job?.packedTotalKg != null ? `${job.packedTotalKg.toFixed(0)} kg` : '—'}</p></div>
      </div>

      <label className="block text-xs font-medium text-gray-600">Driver
        <select value={driverId} onChange={e => setDriverId(e.target.value)} className={sel}>
          <option value="">Select driver…</option>
          {drivers.map(d => <option key={d._id} value={d._id}>{d.name} · {d.phone}</option>)}
          <option value="new">+ New driver…</option>
        </select>
      </label>
      {driverId === 'new' && (
        <div className="grid grid-cols-2 gap-2">
          <input placeholder="Driver name" value={newDriver.name} onChange={e => setNewDriver({ ...newDriver, name: e.target.value })} className={inp} />
          <input placeholder="Driver phone" value={newDriver.phone} onChange={e => setNewDriver({ ...newDriver, phone: e.target.value })} className={inp} />
        </div>
      )}

      <label className="block text-xs font-medium text-gray-600">Truck
        <select value={truckId} onChange={e => setTruckId(e.target.value)} className={sel}>
          <option value="">Select truck…</option>
          {trucks.map(t => <option key={t._id} value={t._id}>{t.plate}{t.insuranceNo ? ` · ins. ${t.insuranceNo}` : ''}</option>)}
          <option value="new">+ New truck…</option>
        </select>
      </label>
      {truckId === 'new' && (
        <div className="grid grid-cols-2 gap-2">
          <input placeholder="License plate" value={newTruck.plate} onChange={e => setNewTruck({ ...newTruck, plate: e.target.value })} className={inp} />
          <input placeholder="Insurance number" value={newTruck.insuranceNo} onChange={e => setNewTruck({ ...newTruck, insuranceNo: e.target.value })} className={inp} />
        </div>
      )}

      <label className="block text-xs font-medium text-gray-600">Receiver phone
        <input type="tel" placeholder="Receiver phone" value={receiverPhone} onChange={e => setReceiverPhone(e.target.value)} className={`${inp} w-full mt-1`} />
      </label>

      <button onClick={submit} disabled={loading || busy || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading || busy ? 'Saving…' : 'Confirm Dispatch'}
      </button>
    </div>
  )
}
