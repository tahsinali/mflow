import { useEffect, useState } from 'react'
import { getOnHand, declareEmpty } from './api'

// Shown on the packer's fill card: remaining atta for the variety + a declared-empty cross-check.
export default function PackerStockBar({ grainVariety }: { grainVariety: string }) {
  const [onHand, setOnHand] = useState<number | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try { const m = await getOnHand(); setOnHand(m[grainVariety] ?? 0) } catch { /* ignore */ }
  }
  useEffect(() => { load() }, [grainVariety])

  const markOut = async () => {
    setBusy(true); setMsg(null)
    try {
      const r = await declareEmpty(grainVariety)
      setMsg(r.flagged
        ? `Logged — supervisor will verify (ledger shows ~${Math.round(r.onHand)} kg).`
        : 'Recorded — ledger also shows empty.')
      await load()
    } catch { setMsg("Couldn't record.") }
    finally { setBusy(false) }
  }

  return (
    <div className="mt-2 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2">
      <div className="flex items-center justify-between">
        <span className="text-xs text-gray-500 capitalize">{grainVariety} atta left</span>
        <span className={`text-sm font-semibold tabular-nums ${onHand != null && onHand <= 0 ? 'text-red-600' : 'text-gray-900'}`}>
          {onHand == null ? '…' : `${Math.round(onHand)} kg`}
        </span>
      </div>
      <button onClick={markOut} disabled={busy}
        className="mt-2 w-full flex items-center justify-center gap-1.5 text-xs font-medium border border-red-300 bg-red-50 text-red-700 rounded-lg px-3 py-2 active:bg-red-100 disabled:opacity-50">
        <span aria-hidden>⚠</span> Give low stock alert to supervisor
      </button>
      {msg && <p className="text-[11px] text-gray-500 mt-1">{msg}</p>}
    </div>
  )
}
