import { useState } from 'react'
// Audio alarm suppressed for now — with many mills logging temperature it's noise.
// Re-introduce as a phone vibration/notification once there's a native app. (audioAlert.ts kept.)

export type IncidentIssue = 'temperature' | 'coarseness'
export type IncidentAction = 'cooled' | 'corrected' | 'stopped'

export interface Incident {
  millNumber: number
  issue: IncidentIssue
  action: IncidentAction
  note?: string
}

// Payload posted to /mill-runs/check: either all-clear or a list of incidents.
export type CheckPayload = { allOk: true } | { incidents: Incident[] }

interface Props {
  /** Mill numbers currently running/cooling on the floor. */
  runningMills: number[]
  /** Temperature threshold (kept for context in the heading hint). */
  tempMaxC: number
  onResolve: (payload: CheckPayload) => Promise<void>
}

const ISSUES: IncidentIssue[] = ['temperature', 'coarseness']
const ACTIONS: IncidentAction[] = ['cooled', 'corrected', 'stopped']
const ACTION_LABEL: Record<IncidentAction, string> = { cooled: 'Cooled', corrected: 'Corrected', stopped: 'Stopped' }

export default function MillCheckAlert({ runningMills, tempMaxC, onResolve }: Props) {
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [reporting, setReporting] = useState(false)
  const [machine, setMachine] = useState<number | ''>(runningMills[0] ?? '')
  const [issue, setIssue] = useState<IncidentIssue>('temperature')
  const [action, setAction] = useState<IncidentAction>('cooled')
  const [note, setNote] = useState('')
  const [loading, setLoading] = useState(false)

  const addIncident = () => {
    if (machine === '') return
    setIncidents(prev => [...prev, { millNumber: Number(machine), issue, action, note: note.trim() || undefined }])
    // Reset the draft form for the next incident.
    setIssue('temperature'); setAction('cooled'); setNote('')
    setReporting(false)
  }

  const removeIncident = (idx: number) => setIncidents(prev => prev.filter((_, i) => i !== idx))

  const logCheck = async () => {
    setLoading(true)
    try {
      await onResolve(incidents.length === 0 ? { allOk: true } : { incidents })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-gray-900/60 flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-white rounded-2xl p-5 shadow-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex justify-between items-baseline">
          <h2 className="text-lg font-bold text-gray-900">🌡️ Mill Check</h2>
          <span className="text-xs text-gray-500">
            {runningMills.length} mill{runningMills.length === 1 ? '' : 's'} running
          </span>
        </div>

        {/* Running mills */}
        <div className="flex flex-wrap gap-1.5 my-3">
          {runningMills.map(n => (
            <span key={n} className="flex items-center gap-1.5 text-xs rounded-lg px-2 py-1 text-green-800 bg-green-50 border border-green-200">
              <i className="w-1.5 h-1.5 rounded-full bg-green-600 inline-block" />Mill {n}
            </span>
          ))}
          {runningMills.length === 0 && <span className="text-xs text-gray-400">No mills currently running.</span>}
        </div>

        {/* Common case: one tap */}
        <button
          onClick={logCheck}
          disabled={loading || incidents.length > 0}
          className="w-full bg-green-600 text-white rounded-2xl py-4 text-lg font-bold disabled:opacity-40"
        >
          ✓ All OK
        </button>

        <div className="relative text-center text-xs text-gray-400 my-3">
          <span className="bg-white px-2 relative z-10">or report an issue</span>
          <span className="absolute left-0 top-1/2 w-full h-px bg-gray-200" />
        </div>

        {/* Already-added incidents */}
        {incidents.length > 0 && (
          <div className="space-y-1.5 mb-2">
            {incidents.map((inc, i) => (
              <div key={i} className="flex items-center gap-2 text-sm bg-red-50 border border-red-200 text-red-800 rounded-lg px-2.5 py-2">
                Mill {inc.millNumber} · {inc.issue} · {ACTION_LABEL[inc.action].toLowerCase()}
                {inc.note ? ` (${inc.note})` : ''}
                <button onClick={() => removeIncident(i)} className="ml-auto text-red-600">✕</button>
              </div>
            ))}
          </div>
        )}

        {/* Report-issue form */}
        {reporting ? (
          <div className="space-y-2.5">
            <div>
              <label className="block text-xs text-gray-500 mb-1">Machine</label>
              <select
                value={machine}
                onChange={e => setMachine(e.target.value === '' ? '' : Number(e.target.value))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2.5 text-sm"
              >
                {runningMills.map(n => <option key={n} value={n}>Mill {n}</option>)}
              </select>
            </div>

            <div>
              <label className="block text-xs text-gray-500 mb-1">Issue</label>
              <div className="flex gap-2">
                {ISSUES.map(iss => (
                  <button
                    key={iss} type="button" onClick={() => setIssue(iss)}
                    className={`flex-1 rounded-lg py-2 text-sm border capitalize ${issue === iss ? 'bg-red-50 border-red-200 text-red-600 font-semibold' : 'border-gray-200 text-gray-700'}`}
                  >{iss}</button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs text-gray-500 mb-1">Action taken</label>
              <div className="flex gap-2">
                {ACTIONS.map(a => (
                  <button
                    key={a} type="button" onClick={() => setAction(a)}
                    className={`flex-1 rounded-lg py-2 text-sm border ${action === a ? 'bg-gray-800 text-white border-gray-800' : 'border-gray-200 text-gray-700'}`}
                  >{ACTION_LABEL[a]}</button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs text-gray-500 mb-1">Note (optional)</label>
              <input
                value={note} onChange={e => setNote(e.target.value)}
                placeholder="e.g. reduced feed rate"
                className="w-full border border-gray-200 rounded-lg px-3 py-2.5 text-sm"
              />
            </div>

            <div className="flex gap-2">
              <button
                onClick={addIncident} disabled={machine === ''}
                className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40"
              >+ Add incident</button>
              <button onClick={() => setReporting(false)} className="border border-gray-200 text-gray-600 rounded-lg py-2 px-3 text-sm">Cancel</button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => { setMachine(runningMills[0] ?? ''); setReporting(true) }}
            disabled={runningMills.length === 0}
            className="text-sm text-blue-600 py-1 disabled:opacity-40"
          >+ Report an issue{tempMaxC ? ` (temp max ${tempMaxC}°C)` : ''}</button>
        )}

        <div className="mt-4">
          <button
            onClick={logCheck} disabled={loading}
            className="w-full bg-gray-900 text-white rounded-xl py-3 font-semibold disabled:opacity-50"
          >
            {loading ? 'Logging…' : 'Log check & reset timer'}
          </button>
        </div>

        <p className="text-[11px] text-gray-400 text-center mt-4">
          One alert for all mills. Default is “All OK”.<br />
          Only off-normal machines get logged as incidents.
        </p>
      </div>
    </div>
  )
}
