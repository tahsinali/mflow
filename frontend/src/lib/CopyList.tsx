import { useEffect, useState } from 'react'

// Copies a list one item per line, ready to paste into a sheet or a message (e.g. the products a report left out).
export default function CopyList({ items, label = 'Copy', what = 'items' }: { items: string[]; label?: string; what?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const t = setTimeout(() => setState('idle'), 1500)
    return () => clearTimeout(t)
  }, [state])
  if (!items.length) return null
  const copy = async () => {
    try { await navigator.clipboard.writeText(items.join('\n')); setState('copied') } catch { setState('failed') }
  }
  return (
    <button type="button" onClick={() => void copy()} aria-label={`Copy ${items.length} ${what}, one per line`}
      className="ml-1.5 shrink-0 rounded border border-current px-1.5 py-0.5 text-[11px] font-medium hover:opacity-80">
      {state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : label}
    </button>
  )
}
