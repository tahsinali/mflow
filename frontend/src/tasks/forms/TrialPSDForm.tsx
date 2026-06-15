import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { priorBag, priorEnum, priorStr, priorPsdValues } from './prior'

export default function TrialPSDForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const prior = priorBag(task)
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [values, setValues] = useState<PsdValues>(priorPsdValues(prior))
  const [override, setOverride] = useState<'pass' | 'fail' | null>(prior.overridden === true ? priorEnum(prior, 'result', ['pass', 'fail'] as const) : null)
  const [notTested, setNotTested] = useState<boolean>(prior.notTested === true)
  const [note, setNote] = useState<string>(priorStr(prior, 'notes'))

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
  const overridden = !notTested && override !== null && override !== e.psdResult
  const finalResult = notTested ? 'not_tested' : (override ?? e.psdResult)
  // Trial PSD is advisory and the full PSD table is OPTIONAL: an explicit Pass/Fail is
  // enough on its own; only "not tested" requires a reason. Notes are otherwise optional.
  const canSubmit = notTested
    ? note.trim().length > 0
    : (override !== null || e.complete)

  const toggleNotTested = () => { setNotTested(v => !v); setOverride(null) }

  const submit = () => {
    if (!canSubmit) return
    if (notTested) {
      onSubmit({ result: 'not_tested', notTested: true, notes: note, method: 'trial_psd_form' })
      return
    }
    onSubmit({
      fractions: e.fractions, totalRecovery: e.totalRecovery, inRangeCount: e.inRangeCount,
      psdResult: e.psdResult, result: finalResult, overridden, notes: note, method: 'trial_psd_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <div className={notTested ? 'opacity-40 pointer-events-none' : ''}>
        <PSDTable spec={spec} values={values} onChange={setValues} />
      </div>
      {!notTested && finalResult === 'fail' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Trial out of spec — adjust mill setup before the full run. (Recorded; run not blocked.)
        </p>
      )}
      {!notTested && (
        <div>
          <p className="text-xs text-gray-500 mb-1">Override result (optional)</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setOverride(o => o === 'pass' ? null : 'pass')}
              className={`rounded-lg py-2 text-sm border ${override === 'pass' ? 'bg-green-600 text-white' : 'border-gray-200'}`}>Pass</button>
            <button type="button" onClick={() => setOverride(o => o === 'fail' ? null : 'fail')}
              className={`rounded-lg py-2 text-sm border ${override === 'fail' ? 'bg-red-600 text-white' : 'border-gray-200'}`}>Fail</button>
          </div>
        </div>
      )}
      <button type="button" onClick={toggleNotTested}
        className={`w-full rounded-lg py-2 text-sm border ${notTested ? 'bg-gray-700 text-white border-gray-700' : 'border-gray-200 text-gray-600'}`}>
        {notTested ? '✓ Marked not tested' : 'Mark as not tested'}
      </button>
      <label className="block text-xs text-gray-600">{notTested ? 'Reason not tested (required)' : 'Notes (optional)'}
        <input value={note} onChange={ev => setNote(ev.target.value)}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : notTested ? 'Save (Not Tested)' : `Save Trial PSD (${finalResult.toUpperCase()})`}
      </button>
    </div>
  )
}
