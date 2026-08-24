import { PSD_FIELDS, evaluatePSD } from './psdFields'
import type { PsdSpec, PsdValues } from './psdFields'

interface Props {
  spec: PsdSpec
  values: PsdValues
  onChange: (v: PsdValues) => void
}

export default function PSDTable({ spec, values, onChange }: Props) {
  const e = evaluatePSD(spec, values)
  const set = (key: string, raw: string) =>
    onChange({ ...values, [key]: raw === '' ? '' : Number(raw) })

  return (
    <div className="space-y-2">
      {PSD_FIELDS.map(f => {
        const r = spec[f.key]
        const entered = values[f.key] !== ''
        const bad = entered && !e.perField[f.key].inRange
        return (
          <label key={f.key} className="block text-xs text-ink-soft">
            {f.label} <span className="text-ink-faint">({r.min}–{r.max}%)</span>
            <input type="number" step="0.01" value={values[f.key]}
              onChange={ev => set(f.key, ev.target.value)}
              className={`mt-1 w-full border rounded-lg px-3 py-2 text-sm ${bad ? 'border-bad bg-bad-soft' : 'border-line'}`} />
          </label>
        )
      })}
      <div className="bg-surface rounded-lg p-3 text-center">
        <p className="text-xs text-ink-faint">Total recovery</p>
        <p className={`text-lg font-bold ${e.recoveryWarning ? 'text-warn' : 'text-ink'}`}>{e.totalRecovery}%</p>
        {e.recoveryWarning && <p className="text-xs text-warn mt-1">{e.recoveryWarning}</p>}
      </div>
      <p className="text-center text-sm">
        <span className="text-ink-soft">{e.inRangeCount}/6 in range → </span>
        <span className={e.psdResult === 'pass' ? 'text-good font-semibold' : 'text-bad font-semibold'}>PSD {e.psdResult.toUpperCase()}</span>
      </p>
    </div>
  )
}
