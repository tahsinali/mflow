interface Props {
  items: string[]
  checked: Record<string, boolean>
  onChange: (next: Record<string, boolean>) => void
}

export default function ChecklistField({ items, checked, onChange }: Props) {
  return (
    <div className="space-y-2">
      {items.map(item => (
        <label key={item} className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="rounded"
            checked={!!checked[item]}
            onChange={e => onChange({ ...checked, [item]: e.target.checked })}
          />
          {item}
        </label>
      ))}
    </div>
  )
}
