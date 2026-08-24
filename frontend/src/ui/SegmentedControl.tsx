import type { ReactNode } from 'react'

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
}

// One reusable pill-group for every single-select row of chips (period, status filter, unit basis, …).
export default function SegmentedControl<T extends string>({
  options, value, onChange, className = '',
}: { options: SegmentedOption<T>[]; value: T; onChange: (v: T) => void; className?: string }) {
  return (
    <div className={`inline-flex flex-wrap gap-0.5 rounded-full bg-surface-alt p-1 backdrop-blur-lg ${className}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={`rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
            value === opt.value ? 'bg-surface text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}
