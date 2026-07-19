import NumberField from './NumberField'
import type { useQualitySpecs } from './useQualitySpecs'

// A numeric QC reading with its acceptance limit underneath, turning red the moment the value leaves
// spec. Where no reviewed limit exists it renders exactly like a plain NumberField — which is how the
// whole registry can be filled in gradually without changing how any form behaves in the meantime.
export default function SpecField(
  { param, label, value, onChange, placeholder, step, spec }: {
    param: string
    label: string
    value: number | ''
    onChange: (v: number | '') => void
    placeholder?: string
    step?: string
    spec: ReturnType<typeof useQualitySpecs>
  },
) {
  const verdict = spec.judge(param, value)
  const limit = spec.limitLabel(param)
  const out = verdict === 'out'
  return (
    <div className={out ? 'rounded-lg ring-1 ring-red-400 bg-red-50 p-1 -m-1' : undefined}>
      <NumberField label={label} value={value} onChange={onChange} placeholder={placeholder} step={step} />
      {limit && (
        <p className={`text-[10px] mt-0.5 ${out ? 'text-red-600 font-medium' : 'text-gray-400'}`}>
          {out ? `${limit} · OUT OF SPEC` : limit}
        </p>
      )}
    </div>
  )
}
