import { useState } from 'react'

interface MillSetupData {
  millNumber: number
  stoneGapMm: number
  rpm: number
}

interface Props {
  onSubmit: (data: MillSetupData) => void
  loading: boolean
}

export default function MillSetupForm({ onSubmit, loading }: Props) {
  const [millNumber, setMillNumber] = useState(1)
  const [stoneGapMm, setStoneGapMm] = useState<number | ''>('')
  const [rpm, setRpm] = useState<number | ''>('')

  const handleSubmit = () => {
    if (stoneGapMm === '' || rpm === '') return
    onSubmit({ millNumber, stoneGapMm: Number(stoneGapMm), rpm: Number(rpm) })
  }

  return (
    <div className="space-y-3 mt-3">
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Mill Number</label>
        <select
          value={millNumber}
          onChange={e => setMillNumber(Number(e.target.value))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        >
          {[1, 2, 3, 4, 5].map(n => (
            <option key={n} value={n}>Mill {n}</option>
          ))}
        </select>
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Stone Gap (mm)</label>
        <input
          type="number"
          step="0.1"
          min="0"
          value={stoneGapMm}
          onChange={e => setStoneGapMm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 0.5"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">RPM</label>
        <input
          type="number"
          min="0"
          value={rpm}
          onChange={e => setRpm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 1440"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
      </div>
      <button
        onClick={handleSubmit}
        disabled={loading || stoneGapMm === '' || rpm === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
      >
        {loading ? 'Saving…' : 'Complete Setup'}
      </button>
    </div>
  )
}
