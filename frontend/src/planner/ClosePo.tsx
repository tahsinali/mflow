import { useState } from 'react'
import { apiPost } from '../api/client'
import { errorText } from './view'

// Close a client PO with a reason, or reopen it (Tahsin 2026-11-04) — the Dispatcher's Open POs close action, offered
// on Incoming demand and Progress too. One fixed reason list (server: services/closeReasons, which refuses any other);
// "Will not fulfill" is our call, "Client cancelled" theirs. Closing takes the PO out of the plan; it shows grey.
export const CLOSE_REASONS = ['Client cancelled', 'Partially fulfilled', 'Will not fulfill', 'PO expired', 'Duplicate / entered by mistake', 'Fully shipped'] as const

// pos: the POs this acts on, each with its client GSTIN (a run can mix a client's GSTINs).
export default function ClosePo({ pos, closed, onDone }: {
  pos: { poNumber: string; clientGstin: string }[]; closed: boolean; onDone: (text: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const label = pos.map(p => p.poNumber).join(', ')
  const stop = (e: React.SyntheticEvent) => e.stopPropagation()
  const link = 'font-bold text-accent-ink underline disabled:opacity-50'

  const close = async () => {
    if (!reason) return
    setBusy(true); setErr(null)
    try {
      const r = await apiPost<{ closed: string[] }>('/challans/close-pos', {
        reason: note.trim() ? `${reason} — ${note.trim()}` : reason, pos })
      setOpen(false); setReason(''); setNote('')
      onDone(`Closed ${r.closed.join(', ') || label}: ${reason}`)
    } catch (e) { setErr(errorText(e)) } finally { setBusy(false) }
  }
  const reopen = async () => {
    setBusy(true); setErr(null)
    try {
      // Each PO on its own; one already open is not an error.
      for (const p of pos) {
        try { await apiPost('/challans/reopen-po', p) }
        catch (e) { if (!String((e as Error)?.message ?? '').includes('not_closed')) throw e }
      }
      onDone(`Reopened ${label}`)
    } catch (e) { setErr(errorText(e)) } finally { setBusy(false) }
  }

  if (closed) return (
    <span className="ml-1.5 inline-flex items-center gap-1" onClick={stop}>
      <button type="button" className={link} disabled={busy} title="Open this PO again: it goes back into the plan" onClick={() => void reopen()}>Reopen</button>
      {err && <span className="text-bad">{err}</span>}
    </span>
  )
  if (!open) return (
    <button type="button" className={`ml-1.5 ${link}`} draggable={false} title="Close this PO with a reason: it leaves the plan and shows grey"
      onClick={e => { stop(e); setOpen(true) }}>Close…</button>
  )
  return (
    <span className="ml-1.5 inline-flex flex-wrap items-center gap-1" onClick={stop} onMouseDown={stop} draggable={false} onDragStart={e => e.preventDefault()}>
      <select value={reason} onChange={e => setReason(e.target.value)} aria-label="Close reason" autoFocus
        className="rounded border border-line bg-surface px-1 py-0.5 text-[11px]">
        <option value="">Reason…</option>
        {CLOSE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
      </select>
      <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)" maxLength={200}
        className="w-32 rounded border border-line bg-surface px-1 py-0.5 text-[11px]" />
      <button type="button" className={link} disabled={!reason || busy} onClick={() => void close()}>{busy ? 'Closing…' : `Close ${pos.length > 1 ? `${pos.length} POs` : 'PO'}`}</button>
      <button type="button" className="text-ink-soft underline" onClick={() => { setOpen(false); setErr(null) }}>Cancel</button>
      {err && <span className="text-bad">{err}</span>}
    </span>
  )
}
