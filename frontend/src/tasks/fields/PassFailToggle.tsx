export type PassFail = 'pass' | 'fail' | 'not_tested'

interface Props {
  value: PassFail | null
  onChange: (v: PassFail) => void
  passLabel?: string
  failLabel?: string
  notTestedLabel?: string
}

// Three-way quality verdict. "Not Tested" is the non-committal default so a check is never recorded
// as passed unless someone actually passed it. Only 'fail' gates the workflow (see taskEngine).
export default function PassFailToggle({
  value, onChange, passLabel = '✓ Pass', failLabel = '✕ Fail', notTestedLabel = 'Proceed w/o test',
}: Props) {
  const base = 'border rounded-lg py-2.5 text-sm font-medium'
  const idle = 'border-gray-300 bg-gray-50 text-gray-700'
  return (
    <div className="grid grid-cols-3 gap-2">
      <button type="button" onClick={() => onChange('pass')}
        className={`${base} ${value === 'pass' ? 'bg-green-600 text-white' : idle}`}>{passLabel}</button>
      <button type="button" onClick={() => onChange('fail')}
        className={`${base} ${value === 'fail' ? 'bg-red-600 text-white' : idle}`}>{failLabel}</button>
      <button type="button" onClick={() => onChange('not_tested')}
        className={`${base} ${value === 'not_tested' ? 'bg-slate-500 text-white' : idle}`}>{notTestedLabel}</button>
    </div>
  )
}
