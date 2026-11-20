import { useEffect, useState } from 'react'

// Copy PO numbers to look them up elsewhere (Tahsin 2026-11-06): one per line, ready to paste.
// className: a different look where there is room (the PO pop-up shows it as a button).
export default function CopyPos({ poNumbers, label, className }: { poNumbers: string[]; label?: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const t = setTimeout(() => setState('idle'), 1500)
    return () => clearTimeout(t)
  }, [state])
  if (!poNumbers.length) return null
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try { await navigator.clipboard.writeText(poNumbers.join('\n')); setState('copied') } catch { setState('failed') }
  }
  const name = label ?? (poNumbers.length > 1 ? 'Copy POs' : 'Copy')
  return (
    <button type="button" className={className ?? 'ml-1.5 font-bold text-accent-ink underline'} draggable={false} onDragStart={e => e.preventDefault()}
      aria-label={`Copy ${poNumbers.length === 1 ? `PO number ${poNumbers[0]}` : `${poNumbers.length} PO numbers`}`} title={poNumbers.join(', ')} onClick={e => void copy(e)}>
      {state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : name}
    </button>
  )
}
