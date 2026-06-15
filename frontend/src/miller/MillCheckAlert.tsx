import { useState } from 'react'
// Audio alarm suppressed for now — with many mills logging temperature it's noise.
// Re-introduce as a phone vibration/notification once there's a native app. (audioAlert.ts kept.)

export type CheckAction = 'continue' | 'corrected' | 'cooled' | 'stopped'

export interface CheckResult {
  temperature: number
  fineness: 'normal' | 'fine' | 'coarse'
  action: CheckAction
  notes: string
}

interface Props {
  millNumber: number
  checkCount: number
  tempMaxC: number
  onResolve: (result: CheckResult) => Promise<void>
}

const FINENESS: Array<'normal' | 'fine' | 'coarse'> = ['normal', 'fine', 'coarse']

export default function MillCheckAlert({ millNumber, checkCount, tempMaxC, onResolve }: Props) {
  const [temperature, setTemperature] = useState<number | ''>('')
  const [fineness, setFineness] = useState<'normal' | 'fine' | 'coarse'>('normal')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)

  const tempHigh = temperature !== '' && Number(temperature) > tempMaxC
  const needsRemedy = tempHigh || fineness !== 'normal'

  const resolve = async (action: CheckAction) => {
    if (temperature === '') return
    setLoading(true)
    try {
      await onResolve({ temperature: Number(temperature), fineness, action, notes })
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
              type="number" value={temperature} autoFocus
              onChange={e => setTemperature(e.target.value === '' ? '' : Number(e.target.value))}
              placeholder={`max ${tempMaxC}`}
              className="w-full border-2 border-gray-300 rounded-lg px-3 py-3 text-lg text-center focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <p className="text-sm font-medium text-gray-700 mb-1">Fineness</p>
            <div className="grid grid-cols-3 gap-2">
              {FINENESS.map(f => (
                <button type="button" key={f} onClick={() => setFineness(f)}
                  className={`rounded-lg py-2 text-sm border capitalize ${fineness === f ? (f === 'normal' ? 'bg-green-600 text-white border-green-600' : 'bg-amber-600 text-white border-amber-600') : 'border-gray-200'}`}>{f}</button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">Notes (optional)</label>
            <input type="text" value={notes} onChange={e => setNotes(e.target.value)}
              placeholder="Any observations…"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </div>

          {needsRemedy ? (
            <div className="space-y-2">
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {tempHigh ? `Temperature over ${tempMaxC}°C. ` : ''}{fineness !== 'normal' ? `Grind is ${fineness}. ` : ''}Choose an action.
              </p>
              <button onClick={() => resolve('corrected')} disabled={loading || temperature === ''}
                className="w-full bg-blue-600 text-white rounded-lg py-3 font-bold disabled:opacity-50">Mark corrected (keep running)</button>
              <button onClick={() => resolve('cooled')} disabled={loading || temperature === ''}
                className="w-full bg-orange-600 text-white rounded-lg py-3 font-bold disabled:opacity-50">Halt to cool</button>
              <button onClick={() => resolve('stopped')} disabled={loading || temperature === ''}
                className="w-full bg-gray-700 text-white rounded-lg py-3 font-bold disabled:opacity-50">Stop milling</button>
            </div>
          ) : (
            <button onClick={() => resolve('continue')} disabled={loading || temperature === ''}
              className="w-full bg-blue-600 text-white rounded-lg py-3 text-lg font-bold disabled:opacity-50">
              {loading ? 'Logging…' : 'Log Check & Continue'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
