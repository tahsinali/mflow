interface Props {
  label: string
  value: string
  options: string[]
  onChange: (v: string) => void
}

export default function ChoiceSelect({ label, value, options, onChange }: Props) {
  return (
    <label className="block text-xs font-medium text-ink-soft">
      {label}
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className="mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm"
      >
        {options.map(o => <option key={o} value={o}>{o}</option>)}
      </select>
    </label>
  )
}
