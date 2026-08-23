import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

type ClientFmt = { clientGstin: string; clientName: string; format: 'millstory' | 'noice' }
type ClientTerm = { clientGstin: string; clientName: string; shortName: string; paymentTermsDays: number; billingEmail: string; sendReminders: boolean }

// Client master — the sell-side counterpart to Vendors. Pulled out of Company Admin so client
// payment terms (AR) and per-client batch-code format live in one place. Managers only
// (plant + ops, matching the /client-terms + /client-batch-format edit roles).
export default function ClientSetupPage() {
  const [clients, setClients] = useState<ClientFmt[]>([])
  const [clientTerms, setClientTerms] = useState<ClientTerm[]>([])
  const [savingClient, setSavingClient] = useState<string | null>(null)
  const [dirtyClients, setDirtyClients] = useState<Set<string>>(new Set())

  const load = async () => {
    setClients((await apiGet<{ clients: ClientFmt[] }>('/client-batch-format')).clients)
    setClientTerms((await apiGet<{ clients: ClientTerm[] }>('/client-terms')).clients)
  }
  useEffect(() => { load() }, [])

  // Per-client AR terms: edit locally (marks the row dirty), persist on the row's Save button.
  const updateClientTerm = (gstin: string, patch: Partial<ClientTerm>) => {
    setClientTerms(prev => prev.map(x => x.clientGstin === gstin ? { ...x, ...patch } : x))
    setDirtyClients(prev => new Set(prev).add(gstin))
  }
  const saveClientTerm = async (c: ClientTerm) => {
    setSavingClient(c.clientGstin)
    try {
      await apiPut('/client-terms', { clientGstin: c.clientGstin, clientName: c.clientName, shortName: c.shortName, paymentTermsDays: c.paymentTermsDays, billingEmail: c.billingEmail, sendReminders: c.sendReminders })
      setDirtyClients(prev => { const n = new Set(prev); n.delete(c.clientGstin); return n })
    } catch { await load() }
    finally { setSavingClient(null) }
  }
  const setClientFormat = async (c: ClientFmt, format: 'millstory' | 'noice') => {
    setClients(prev => prev.map(x => x.clientGstin === c.clientGstin ? { ...x, format } : x))  // optimistic
    try { await apiPut('/client-batch-format', { clientGstin: c.clientGstin, clientName: c.clientName, format }) }
    catch { await load() }  // revert to server truth on failure
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Client Setup</h1>
      <p className="text-xs text-gray-400 -mt-2">The clients you sell to — display short name, payment terms, and batch-code format.</p>

      {/* Per-client AR terms */}
      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Client payment terms · Accounts Receivable</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">An optional short display name (used on dense tables/cards instead of the full legal name), net days from dispatch each client pays, and an optional billing email. Tick "email client" to send that client a reminder digest (only if a billing email is set).</p>
        <div className="space-y-2">
          {clientTerms.map(c => (
            <div key={c.clientGstin} className="border-t first:border-t-0 pt-2 first:pt-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-gray-800 truncate">{c.clientName || c.clientGstin}</span>
                <span className="text-[11px] text-gray-400 truncate">{c.clientGstin}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-gray-500 flex items-center gap-1">
                  Short name
                  <input type="text" value={c.shortName} placeholder={c.clientName || '—'} maxLength={24}
                    onChange={e => updateClientTerm(c.clientGstin, { shortName: e.target.value })}
                    className="w-28 border border-gray-200 rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-[11px] text-gray-500 flex items-center gap-1">
                  Terms
                  <input type="number" min={0} max={365} value={c.paymentTermsDays}
                    onChange={e => updateClientTerm(c.clientGstin, { paymentTermsDays: Number(e.target.value) })}
                    className="w-16 border border-gray-200 rounded px-2 py-1 text-sm text-right tabular-nums" /> days
                </label>
                <input type="email" value={c.billingEmail} placeholder="billing email"
                  onChange={e => updateClientTerm(c.clientGstin, { billingEmail: e.target.value })}
                  className="flex-1 min-w-[10rem] border border-gray-200 rounded px-2 py-1 text-sm" />
                <label className="text-[11px] text-gray-600 flex items-center gap-1">
                  <input type="checkbox" checked={c.sendReminders} onChange={e => updateClientTerm(c.clientGstin, { sendReminders: e.target.checked })} />
                  email client
                </label>
                <button onClick={() => saveClientTerm(c)} disabled={savingClient === c.clientGstin || !dirtyClients.has(c.clientGstin)}
                  className="ml-auto bg-gray-900 text-white rounded px-3 py-1 text-xs font-semibold disabled:opacity-40">
                  {savingClient === c.clientGstin ? 'Saving…' : dirtyClients.has(c.clientGstin) ? 'Save' : 'Saved'}</button>
              </div>
            </div>
          ))}
          {clientTerms.length === 0 && <p className="text-sm text-gray-400">No clients yet — they appear once SKU mappings or dispatches exist.</p>}
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Batch-code format · by client</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Which batch-code format the QM's Release Batch Code card auto-suggests per client. Mill Story = own brand (FirstClub, Blinkit Gourmet, DTC); NOICE = Rainier private-label. Unset defaults to Mill Story. NOICE's 2-digit per-SKU codes are set in the SKU Catalog.</p>
        <div className="space-y-1.5">
          {clients.map(c => (
            <div key={c.clientGstin} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2">
              <div className="flex-1 min-w-0">
                <span className="block text-sm font-medium truncate">{c.clientName || '—'}</span>
                <span className="text-[11px] text-gray-400">{c.clientGstin}</span>
              </div>
              <div className="flex gap-1 shrink-0">
                {(['millstory', 'noice'] as const).map(f => (
                  <button key={f} onClick={() => setClientFormat(c, f)}
                    className={`px-2.5 py-1 rounded-lg text-xs border ${c.format === f ? 'bg-blue-600 text-white border-blue-600 font-semibold' : 'bg-white border-gray-200 text-gray-600'}`}>
                    {f === 'millstory' ? 'Mill Story' : 'NOICE'}</button>
                ))}
              </div>
            </div>
          ))}
          {clients.length === 0 && <p className="text-sm text-gray-400">No clients yet — they appear once SKU mappings exist.</p>}
        </div>
      </div>
    </div>
  )
}
