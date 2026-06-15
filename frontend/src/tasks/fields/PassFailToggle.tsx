interface Props {
  value: 'pass' | 'fail' | null
  onChange: (v: 'pass' | 'fail') => void
  passLabel?: string
  failLabel?: string
}

export default function PassFailToggle({ value, onChange, passLabel = '✓ Pass', failLabel = '✕ Fail' }: Props) {
  const base = 'border rounded-lg py-2.5 text-sm font-medium'
  const idle = 'border-gray-300 bg-gray-50 text-gray-700'
  return (
    <div className="grid grid-cols-2 gap-2">
      <button type="button" onClick={() => onChange('pass')}
        className={`${base} ${value === 'pass' ? 'bg-green-600 text-white' : idle}`}>{passLabel}</button>
      <button type="button" onClick={() => onChange('fail')}
        className={`${base} ${value === 'fail' ? 'bg-red-600 text-white' : idle}`}>{failLabel}</button>
    </div>
  )
}
