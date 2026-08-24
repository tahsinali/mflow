import type { HTMLAttributes } from 'react'

// Glass surface used for funnel tiles, GRN detail cards, and the "more filters" panel.
export default function Card({ children, className = '', ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...rest} className={`rounded-2xl border border-line bg-surface shadow-sm backdrop-blur-lg ${className}`}>
      {children}
    </div>
  )
}
