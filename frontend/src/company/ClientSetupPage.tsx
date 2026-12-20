import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

type ClientFmt = { clientGstin: string; clientName: string; format: 'millstory' | 'noice' }
type ClientChannel = 'firstclub' | 'noice' | 'blinkit'
type ClientTerm = { clientGstin: string; clientName: string; shortName: string; customerCode: string; address: string; placeOfSupply: string; stateName: string; pin: string; paymentTermsDays: number; actualPaymentDays: number | null; billingEmail: string; sendReminders: boolean; channel: ClientChannel | null; dispatchDaysFromPoDate: number | null }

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
      await apiPut('/client-terms', { clientGstin: c.clientGstin, clientName: c.clientName, shortName: c.shortName, customerCode: c.customerCode, address: c.address, placeOfSupply: c.placeOfSupply, stateName: c.stateName, pin: c.pin, paymentTermsDays: c.paymentTermsDays, actualPaymentDays: c.actualPaymentDays, billingEmail: c.billingEmail, sendReminders: c.sendReminders, channel: c.channel, dispatchDaysFromPoDate: c.dispatchDaysFromPoDate })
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
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-ink">Client Setup</h1>
      <p className="text-xs text-ink-faint -mt-2">The clients you sell to — display short name, payment terms, and batch-code format.</p>

      {/* Per-client AR terms */}
      <div className="bg-surface rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Client payment terms · Accounts Receivable</p>
        <p className="text-xs text-ink-soft mt-1 mb-3">An optional short display name (used on dense tables/cards instead of the full legal name), net days from dispatch each client pays, and an optional billing email. Tick "email client" to send that client a reminder digest (only if a billing email is set).</p>
        <div className="space-y-2">
          {clientTerms.map(c => (
            <div key={c.clientGstin} className="border-t first:border-t-0 pt-2 first:pt-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-ink truncate">{c.clientName || c.clientGstin}</span>
                <span className="text-[11px] text-ink-faint truncate">{c.clientGstin}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  Short name
                  <input type="text" value={c.shortName} placeholder={c.clientName || '—'} maxLength={24}
                    onChange={e => updateClientTerm(c.clientGstin, { shortName: e.target.value })}
                    className="w-28 border border-line rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1" title="The code this client is filed under on the tax invoices we issue them — printed on every invoice">
                  Customer code
                  <input type="text" value={c.customerCode} placeholder="C006" maxLength={16}
                    onChange={e => updateClientTerm(c.clientGstin, { customerCode: e.target.value.toUpperCase() })}
                    className="w-20 border border-line rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1" title="Sales channel this client bills under — groups invoices on B2B Billing">
                  Channel
                  <select value={c.channel ?? ''} onChange={e => updateClientTerm(c.clientGstin, { channel: (e.target.value || null) as ClientChannel | null })}
                    className="border border-line rounded px-1.5 py-1 text-sm">
                    <option value="">Untagged</option>
                    <option value="firstclub">FirstClub</option>
                    <option value="noice">Noice</option>
                    <option value="blinkit">Blinkit</option>
                  </select>
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  Terms
                  <input type="number" min={0} max={365} value={c.paymentTermsDays}
                    onChange={e => updateClientTerm(c.clientGstin, { paymentTermsDays: Number(e.target.value) })}
                    className="w-16 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" /> days
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1"
                  title="How long this client really takes to pay, counted from dispatch. The Ledger uses it to date the money coming in. Blank = use the agreed terms. Reminders still follow the terms.">
                  Usually pays in
                  <input type="number" min={0} max={365} value={c.actualPaymentDays ?? ''} placeholder="—"
                    onChange={e => updateClientTerm(c.clientGstin, { actualPaymentDays: e.target.value === '' ? null : Number(e.target.value) })}
                    className="w-16 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" /> days
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1"
                  title="Every new Sales Order from this client EXPIRES this many days after the PO's own date (as printed on the PDF), and is due for dispatch the same day — the dates printed on the PO are then ignored. Blank = no rule (dates are read from the PO / entered in review).">
                  PO expiry
                  <input type="number" min={0} max={60} value={c.dispatchDaysFromPoDate ?? ''} placeholder="—"
                    onChange={e => updateClientTerm(c.clientGstin, { dispatchDaysFromPoDate: e.target.value === '' ? null : Number(e.target.value) })}
                    className="w-14 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" /> days after PO date (dispatch same day)
                </label>
                <input type="email" value={c.billingEmail} placeholder="billing email"
                  onChange={e => updateClientTerm(c.clientGstin, { billingEmail: e.target.value })}
                  className="flex-1 min-w-[10rem] border border-line rounded px-2 py-1 text-sm" />
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  <input type="checkbox" checked={c.sendReminders} onChange={e => updateClientTerm(c.clientGstin, { sendReminders: e.target.checked })} />
                  email client
                </label>
                <button onClick={() => saveClientTerm(c)} disabled={savingClient === c.clientGstin || !dirtyClients.has(c.clientGstin)}
                  className="ml-auto bg-ink text-canvas rounded px-3 py-1 text-xs font-semibold disabled:opacity-40">
                  {savingClient === c.clientGstin ? 'Saving…' : dirtyClients.has(c.clientGstin) ? 'Save' : 'Saved'}</button>
              </div>
              {/* Second row: what prints in the buyer block of the tax invoices we issue them. Place of
                  supply is a GST field — it decides CGST+SGST vs IGST — so it is typed, not inferred
                  from the address, which is free text. */}
              <div className="flex flex-wrap items-start gap-2 mt-2 pt-2 border-t border-line-soft">
                <span className="text-[10px] uppercase tracking-wide text-ink-faint pt-1.5 w-full sm:w-auto">On our invoices</span>
                <textarea value={c.address} placeholder="registered address" rows={2}
                  onChange={e => updateClientTerm(c.clientGstin, { address: e.target.value })}
                  className="flex-1 min-w-[14rem] border border-line rounded px-2 py-1 text-sm" />
                <label className="text-[11px] text-ink-soft flex items-center gap-1" title="GST place of supply — decides whether the invoice is CGST+SGST or IGST">
                  Place of supply
                  <input type="text" value={c.placeOfSupply} placeholder="Bangalore, Karnataka" maxLength={60}
                    onChange={e => updateClientTerm(c.clientGstin, { placeOfSupply: e.target.value })}
                    className="w-40 border border-line rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  State
                  <input type="text" value={c.stateName} placeholder="Karnataka" maxLength={40}
                    onChange={e => updateClientTerm(c.clientGstin, { stateName: e.target.value })}
                    className="w-28 border border-line rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  Pin
                  <input type="text" value={c.pin} placeholder="560067" maxLength={10}
                    onChange={e => updateClientTerm(c.clientGstin, { pin: e.target.value })}
                    className="w-20 border border-line rounded px-2 py-1 text-sm" />
                </label>
              </div>
            </div>
          ))}
          {clientTerms.length === 0 && <p className="text-sm text-ink-faint">No clients yet — they appear once SKU mappings or dispatches exist.</p>}
        </div>
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Batch-code format · by client</p>
        <p className="text-xs text-ink-soft mt-1 mb-3">Which batch-code format the QM's Release Batch Code card auto-suggests per client. Mill Story = own brand (FirstClub, Blinkit Gourmet, DTC); NOICE = Rainier private-label. Unset defaults to Mill Story. NOICE's 2-digit per-SKU codes are set in the SKU Catalog.</p>
        <div className="space-y-1.5">
          {clients.map(c => (
            <div key={c.clientGstin} className="flex items-center gap-2 border border-line rounded-lg px-3 py-2">
              <div className="flex-1 min-w-0">
                <span className="block text-sm font-medium truncate">{c.clientName || '—'}</span>
                <span className="text-[11px] text-ink-faint">{c.clientGstin}</span>
              </div>
              <div className="flex gap-1 shrink-0">
                {(['millstory', 'noice'] as const).map(f => (
                  <button key={f} onClick={() => setClientFormat(c, f)}
                    className={`px-2.5 py-1 rounded-lg text-xs border ${c.format === f ? 'bg-accent text-white border-accent font-semibold' : 'bg-surface border-line text-ink-soft'}`}>
                    {f === 'millstory' ? 'Mill Story' : 'NOICE'}</button>
                ))}
              </div>
            </div>
          ))}
          {clients.length === 0 && <p className="text-sm text-ink-faint">No clients yet — they appear once SKU mappings exist.</p>}
        </div>
      </div>
    </div>
  )
}
