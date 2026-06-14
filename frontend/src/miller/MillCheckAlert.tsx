import { useState, useEffect } from 'react'
import { startAlarm, stopAlarm } from './audioAlert'

interface Props {
  millNumber: number
  checkCount: number
  onSubmit: (temperature: number, notes: string) => Promise<void>
}

export default function MillCheckAlert({ millNumber, checkCount, onSubmit }: Props) {
  const [temperature, setTemperature] = useState<number | ''>('')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    startAlarm()
    return () => stopAlarm()
  }, [])

  const handleSubmit = async () => {
    if (temperature === '') return
    setLoading(true)
    stopAlarm()
    try {
      await onSubmit(Number(temperature), notes)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-red-600 flex flex-col items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-2xl p-6 shadow-2xl">
        <div className="text-center mb-6">
          <div className="text-5xl mb-3">⚠️</div>
          <h1 className="text-2xl font-bold text-gray-900">Mill Check Required</h1>
          <p className="text-gray-500 mt-1">Mill {millNumber} · Check #{checkCount + 1}</p>
        </div>

        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">
              Mill Temperature (°C) <span className="text-red-500">*</span>
            </label>
            <input
              type="number"
              value={temperature}
              onChange={e => setTemperature(e.target.value === '' ? '' : Number(e.target.value))}
              placeholder="e.g. 45"
              autoFocus
              className="w-full border-2 border-gray-300 rounded-lg px-3 py-3 text-lg text-center focus:outline-none focus:border-blue-500"
            />
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">Notes (optional)</label>
            <input
              type="text"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Any observations…"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </div>
          <button
            onClick={handleSubmit}
            disabled={loading || temperature === ''}
            className="w-full bg-blue-600 text-white rounded-lg py-3 text-lg font-bold disabled:opacity-50"
          >
            {loading ? 'Logging…' : 'Log Check & Continue'}
          </button>
        </div>
      </div>
    </div>
  )
}
