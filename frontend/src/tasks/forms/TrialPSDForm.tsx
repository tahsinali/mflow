import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD, emptyPsdValues } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'

export default function TrialPSDForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [values, setValues] = useState<PsdValues>(emptyPsdValues())
  const [override, setOverride] = useState<'pass' | 'fail' | null>(null)
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) { setSpec(cfg.psdSpec); setState('ready') } else setState('unset') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading spec…</p>
  if (state === 'unset' || !spec) return (
    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-600">
      ⚠ PSD spec not configured for this product. Ask your manager to set it in Product Config.
    </div>
  )

  const e = evaluatePSD(spec, values)
  const finalResult = override ?? e.psdResult
  const overridden = override !== null && override !== e.psdResult
  const canSubmit = e.complete && (!overridden || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      fractions: e.fractions, totalRecovery: e.totalRecovery, inRangeCount: e.inRangeCount,
      psdResult: e.psdResult, result: finalResult, overridden, notes: note, method: 'trial_psd_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <PSDTable spec={spec} values={values} onChange={setValues} />
      {finalResult === 'fail' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Trial out of spec — adjust mill setup before the full run. (Recorded; run not blocked.)
        </p>
      )}
      <div>
        <p className="text-xs text-gray-500 mb-1">Override result (optional)</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOverride(o => o === 'pass' ? null : 'pass')}
            className={`rounded-lg py-2 text-sm border ${override === 'pass' ? 'bg-green-600 text-white' : 'border-gray-200'}`}>Pass</button>
          <button type="button" onClick={() => setOverride(o => o === 'fail' ? null : 'fail')}
            className={`rounded-lg py-2 text-sm border ${override === 'fail' ? 'bg-red-600 text-white' : 'border-gray-200'}`}>Fail</button>
        </div>
      </div>
      {overridden && (
        <label className="block text-xs text-gray-600">Override reason (required)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : `Save Trial PSD (${finalResult.toUpperCase()})`}
      </button>
    </div>
  )
}
