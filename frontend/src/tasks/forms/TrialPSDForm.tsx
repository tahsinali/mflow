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
  const [override, setOverride] = useState<'pass' | 'fail' | null>(
    prior.overridden === true || prior.psdConfigured === false ? priorEnum(prior, 'result', ['pass', 'fail'] as const) : null
  )
  const [notTested, setNotTested] = useState<boolean>(prior.notTested === true)
  const [note, setNote] = useState<string>(priorStr(prior, 'notes'))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) { setSpec(cfg.psdSpec); setState('ready') } else setState('unset') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading spec…</p>

  const hasSpec = !!spec
  const e = hasSpec ? evaluatePSD(spec, values) : null
  const overridden = hasSpec && !notTested && override !== null && e !== null && override !== e.psdResult
  const finalResult: 'pass' | 'fail' | 'not_tested' | null =
    notTested ? 'not_tested' : (override ?? (e ? e.psdResult : null))

  // Trial PSD is advisory; the table is OPTIONAL. With a spec, an explicit Pass/Fail OR a complete
  // table suffices. With NO spec configured, a Pass/Fail must be chosen (there are no numbers to
  // enter). "Not tested" always requires a reason.
  const canSubmit = notTested
    ? note.trim().length > 0
    : hasSpec
      ? (override !== null || (e?.complete ?? false))
      : override !== null

  const submit = () => {
    if (!canSubmit) return
    if (notTested) {
      onSubmit({ result: 'not_tested', notTested: true, notes: note, method: 'trial_psd_form' })
      return
    }
    if (!hasSpec || !e) {
      // No PSD spec configured — record the QM's Pass/Fail without spec evaluation.
      onSubmit({ result: override, psdConfigured: false, notes: note, method: 'trial_psd_form' })
      return
    }
    onSubmit({
      fractions: e.fractions, totalRecovery: e.totalRecovery, inRangeCount: e.inRangeCount,
      psdResult: e.psdResult, result: finalResult, overridden, notes: note, method: 'trial_psd_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      {hasSpec ? (
        <div className={notTested ? 'opacity-40 pointer-events-none' : ''}>
          <PSDTable spec={spec!} values={values} onChange={setValues} />
        </div>
      ) : (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-800">
          ⚠ PSD spec not configured for this product. Ask your manager to configure it in Product Config — you can still record a Pass/Fail below.
        </div>
      )}
      <div>
        <p className="text-xs text-gray-500 mb-1">Result</p>
        <div className="grid grid-cols-3 gap-2">
          <button type="button" onClick={() => { setNotTested(false); setOverride('pass') }}
            className={`rounded-lg py-2 text-sm border ${!notTested && override === 'pass' ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>Pass</button>
          <button type="button" onClick={() => { setNotTested(false); setOverride('fail') }}
            className={`rounded-lg py-2 text-sm border ${!notTested && override === 'fail' ? 'bg-red-600 text-white border-red-600' : 'border-gray-200'}`}>Fail</button>
          <button type="button" onClick={() => { setNotTested(true); setOverride(null) }}
            className={`rounded-lg py-2 text-sm border ${notTested ? 'bg-gray-700 text-white border-gray-700' : 'border-gray-200'}`}>Proceed w/o test</button>
        </div>
      </div>
      {!notTested && finalResult === 'fail' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Trial out of spec — adjust mill setup before the full run. (Recorded; run not blocked.)
        </p>
      )}
      <label className="block text-xs text-gray-600">{notTested ? 'Reason for proceeding w/o test (required)' : 'Notes (optional)'}
        <input value={note} onChange={ev => setNote(ev.target.value)}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : notTested ? 'Save (Not Tested)' : `Save Trial PSD${finalResult && finalResult !== 'not_tested' ? ` (${finalResult.toUpperCase()})` : ''}`}
      </button>
    </div>
  )
}
