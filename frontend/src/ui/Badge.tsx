import type { ReactNode } from 'react'

export type BadgeTone = 'good' | 'warn' | 'bad' | 'neutral'

const TONE_CLS: Record<BadgeTone, string> = {
  good: 'bg-good-soft text-good',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-bad-soft text-bad',
  neutral: 'bg-line-soft text-ink-faint',
}
const DOT_CLS: Record<BadgeTone, string> = {
  good: 'bg-good shadow-[0_0_5px_1px_currentColor]',
  warn: 'bg-warn shadow-[0_0_5px_1px_currentColor]',
  bad: 'bg-bad shadow-[0_0_5px_1px_currentColor]',
  neutral: 'bg-ink-faint',
}

// Status pill used across GRN/QC/compliance-style state — swap tone, keep the shape everywhere.
export default function Badge({ tone, children, dot = true }: { tone: BadgeTone; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-bold ${TONE_CLS[tone]}`}>
      {dot && <span className={`h-1.5 w-1.5 flex-none rounded-full ${DOT_CLS[tone]}`} />}
      {children}
    </span>
  )
}
