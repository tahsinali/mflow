import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { apiGet } from '../../api/client'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { priorBag, priorChecks, priorStr, priorEnum, priorPsdValues } from './prior'

const CHECKS = ['Moisture test passed', 'No foreign matter observed', 'Drums labelled correctly']

export default function QCGate1Form({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const prior = priorBag(task)
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [values, setValues] = useState<PsdValues>(priorPsdValues(prior))
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(prior))
  const [note, setNote] = useState(priorStr(prior, 'note'))
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) setSpec(cfg.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, values) : null
  const psdComplete = !spec || !!e?.complete
  // 'not_tested' is non-committal — treat it like "unset" so it never conflicts with the PSD verdict
  // or forces a note. Only an explicit pass/fail is checked against the computed PSD result.
  const chosen = result === 'pass' || result === 'fail'
  const conflict = !!e && e.complete && chosen && (result === 'pass') !== (e.psdResult === 'pass')
  const needsNote = chosen && (!psdComplete || conflict)
  const canSubmit = !!result && (!needsNote || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit || !result) return
    onSubmit({
      checks, note, result, method: 'qc_gate_1_form',
      ...(e ? {
        fractions: e.fractions, totalRecovery: e.totalRecovery,
        inRangeCount: e.inRangeCount, psdResult: e.psdResult,
        psdComplete: e.complete, overridden: conflict,
      } : {}),
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-ink-soft">Particle size distribution</p>
      {spec
        ? <PSDTable spec={spec} values={values} onChange={setValues} />
        : <p className="text-xs text-warn">⚠ PSD spec not configured for this product.</p>}
      <p className="text-xs font-medium text-ink-soft pt-1">Confirm before release</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {result === 'fail' && <p className="text-xs text-bad">Holding will quarantine the lot (qc_hold).</p>}
      {needsNote ? (
        <label className="block text-xs text-warn">
          {conflict ? `Result differs from PSD (${e?.psdResult.toUpperCase()}). Reason (required)` : 'PSD not fully entered — reason (required)'}
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-warn rounded-lg px-3 py-2 text-sm" />
        </label>
      ) : (
        <label className="block text-xs text-ink-soft">Note (optional)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-good text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate'}
      </button>
    </div>
  )
}
