import { useState } from 'react'
import { apiPost } from '../api/client'

// "Need help? Send a message" — the single floor SOS, now also the home for stock-out alerts
// (it replaced the per-form "out of a consumable" + "low stock alert to supervisor" buttons).
// Pick a category + optional detail; it lands on the Live Alarms board as a critical help_request
// SystemFlag, ready for the future notification bus. `context` (e.g. "SH-7 · Fill Pouches") names the spot.
const CATEGORIES = [
  { value: 'raw', label: 'Out of raw materials' },
  { value: 'packing', label: 'Out of packing material' },
  { value: 'other', label: 'Something else' },
] as const

export default function HelpButton({ jobId, context }: { jobId?: string; context?: string }) {
  const [open, setOpen] = useState(false)
  const [category, setCategory] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [err, setErr] = useState(false)

  // "Something else" needs the text; the stock-out categories stand on their own (detail optional).
  const ready = category === 'other' ? !!text.trim() : !!category
  const reset = () => { setCategory(''); setText(''); setErr(false) }

  const send = async () => {
    if (!ready) return
    const label = CATEGORIES.find(c => c.value === category)?.label ?? ''
    const message = category === 'other' ? text.trim() : (text.trim() ? `${label} — ${text.trim()}` : label)
    setBusy(true); setErr(false)
    try {
      await apiPost('/flags/help', { message, category, jobId, context })
      setSent(true)  // stays until the worker dismisses it, so the 10-minute instruction registers
    } catch {
      setErr(true)
    } finally {
      setBusy(false)
    }
  }

  const close = () => { setOpen(false); setSent(false); reset() }

  return (
    <>
      <button type="button" onClick={() => { reset(); setOpen(true) }}
        className="w-full mt-2 text-sm font-medium text-warn bg-warn-soft border border-warn rounded-lg py-2">
        🆘 Need help? Send a message
      </button>

      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-4"
          onClick={() => !busy && !sent && setOpen(false)}>
          <div className="bg-surface-solid rounded-xl w-full max-w-sm p-4 space-y-3 shadow-xl" onClick={e => e.stopPropagation()}>
            <div>
              <p className="font-semibold text-ink">Need help?</p>
              {context && <p className="text-xs text-ink-soft mt-0.5">{context}</p>}
            </div>
            {sent ? (
              <div className="space-y-3 py-2 text-center">
                <p className="text-sm font-semibold text-good">SOS message sent ✓</p>
                <p className="text-xs text-ink-soft">Please contact your supervisor directly if you haven’t received help within 10 minutes.</p>
                <button onClick={close} className="w-full bg-ink text-canvas rounded-lg py-2 text-sm font-medium">Done</button>
              </div>
            ) : (
              <>
                <select value={category} onChange={e => setCategory(e.target.value)}
                  className="w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface">
                  <option value="" disabled>What do you need?</option>
                  {CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
                <textarea value={text} onChange={e => setText(e.target.value)} rows={3} maxLength={500}
                  placeholder={category === 'other'
                    ? 'Describe what you need help with'
                    : 'Add detail (optional) — e.g. which material, how much left'}
                  className="w-full border border-line rounded-lg px-3 py-2 text-sm" />
                {err && <p className="text-xs text-bad">Couldn’t send — check your connection and try again.</p>}
                <div className="flex gap-2">
                  <button onClick={send} disabled={busy || !ready}
                    className="flex-1 bg-warn text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
                    {busy ? 'Sending…' : 'Send to supervisor'}
                  </button>
                  <button onClick={() => setOpen(false)} disabled={busy}
                    className="px-4 border border-line rounded-lg py-2 text-sm">Cancel</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
