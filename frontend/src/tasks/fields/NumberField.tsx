interface Props {
  label: string
  value: number | ''
  onChange: (v: number | '') => void
  placeholder?: string
  step?: string
  suffix?: string
}

export default function NumberField({ label, value, onChange, placeholder, step, suffix }: Props) {
  return (
    <label className="block text-xs font-medium text-gray-600">
      {label}{suffix ? ` (${suffix})` : ''}
      <input
        type="number"
        step={step}
        value={value}
        placeholder={placeholder}
        onChange={e => onChange(e.target.value === '' ? '' : Number(e.target.value))}
        className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
      />
    </label>
  )
}
