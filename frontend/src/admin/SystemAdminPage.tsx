import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiPut, apiDelete } from '../api/client'
import { useAuth } from '../auth/AuthContext'

type Sched = { leadTimeOffsetDays: { milling: number; sieving: number; packing: number; dispatch: number; inbound: number }; weeklyOffDays: number[]; holidays: string[]; runHorizonDays: number }
type ClientFmt = { clientGstin: string; clientName: string; format: 'millstory' | 'noice' }
type ClientTerm = { clientGstin: string; clientName: string; paymentTermsDays: number; billingEmail: string; sendReminders: boolean }
type Carton = { packSizeGrams: number; packsPerCarton: number }

const DEMO_ORG = 'millstory-demo'

export default function SystemAdminPage() {
  const { user } = useAuth()
  const isDemo = user?.orgId === DEMO_ORG
  const [confirm, setConfirm] = useState<'resetdemo' | null>(null)
  const [resetting, setResetting] = useState(false)
  const [interval, setIntervalMin] = useState<number | ''>('')
  const [savedInterval, setSavedInterval] = useState<number | null>(null)
  const [savingInterval, setSavingInterval] = useState(false)
  const [intervalError, setIntervalError] = useState<string | null>(null)
  const [sched, setSched] = useState<Sched | null>(null)
  const [newHol, setNewHol] = useState('')
  const [clients, setClients] = useState<ClientFmt[]>([])
  const [cartons, setCartons] = useState<Carton[]>([])
  const [newCartonSize, setNewCartonSize] = useState<number | ''>('')
  const [newCartonPer, setNewCartonPer] = useState<number | ''>('')
  const [notifyEmails, setNotifyEmails] = useState<string[]>([])
  const [newEmail, setNewEmail] = useState('')
  const [savingEmails, setSavingEmails] = useState(false)
  const [emailErr, setEmailErr] = useState<string | null>(null)
  // Accounts receivable/payable config
  const [clientTerms, setClientTerms] = useState<ClientTerm[]>([])
  const [financeEmails, setFinanceEmails] = useState<string[]>([])
  const [newFinanceEmail, setNewFinanceEmail] = useState('')
  const [savingFinance, setSavingFinance] = useState(false)
  const [defaults, setDefaults] = useState<{ receivable: number; payable: number }>({ receivable: 0, payable: 0 })
  const [savingClient, setSavingClient] = useState<string | null>(null)
  const [dirtyClients, setDirtyClients] = useState<Set<string>>(new Set())

  const load = async () => {
    const cfg = await apiGet<{ millCheckIntervalMinutes: number }>('/mill-runs/config')
    setSavedInterval(cfg.millCheckIntervalMinutes)
    setIntervalMin(cfg.millCheckIntervalMinutes)
    const sc = await apiGet<Sched & { poNotifyEmails?: string[]; financeNotifyEmails?: string[]; defaultReceivableTermsDays?: number; defaultPayableTermsDays?: number }>('/admin/scheduling-config')
    setSched(sc)
    setNotifyEmails(sc.poNotifyEmails ?? [])
    setFinanceEmails(sc.financeNotifyEmails ?? [])
    setDefaults({ receivable: sc.defaultReceivableTermsDays ?? 0, payable: sc.defaultPayableTermsDays ?? 0 })
    setClients((await apiGet<{ clients: ClientFmt[] }>('/client-batch-format')).clients)
    setClientTerms((await apiGet<{ clients: ClientTerm[] }>('/client-terms')).clients)
    setCartons((await apiGet<{ items: Carton[] }>('/carton-config')).items)
  }

  // Per-client AR terms: edit locally (marks the row dirty), persist on the row's Save button.
  const updateClientTerm = (gstin: string, patch: Partial<ClientTerm>) => {
    setClientTerms(prev => prev.map(x => x.clientGstin === gstin ? { ...x, ...patch } : x))
    setDirtyClients(prev => new Set(prev).add(gstin))
  }
  const saveClientTerm = async (c: ClientTerm) => {
    setSavingClient(c.clientGstin)
    try {
      await apiPut('/client-terms', { clientGstin: c.clientGstin, clientName: c.clientName, paymentTermsDays: c.paymentTermsDays, billingEmail: c.billingEmail, sendReminders: c.sendReminders })
      setDirtyClients(prev => { const n = new Set(prev); n.delete(c.clientGstin); return n })
    } catch { await load() }
    finally { setSavingClient(null) }
  }
  const saveFinance = async (emails: string[], recv: number, pay: number) => {
    setSavingFinance(true)
    try { await apiPatch('/admin/scheduling-config', { financeNotifyEmails: emails, defaultReceivableTermsDays: recv, defaultPayableTermsDays: pay }); setFinanceEmails(emails); setDefaults({ receivable: recv, payable: pay }) }
    catch { await load() }
    finally { setSavingFinance(false) }
  }

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  const addEmail = async () => {
    const e = newEmail.trim().toLowerCase()
    if (!EMAIL_RE.test(e)) { setEmailErr('Enter a valid email address.'); return }
    if (notifyEmails.includes(e)) { setEmailErr('Already in the list.'); return }
    setNewEmail('')
    await saveEmails([...notifyEmails, e])
  }
  const saveEmails = async (next: string[]) => {
    setSavingEmails(true); setEmailErr(null)
    try { await apiPatch('/admin/scheduling-config', { poNotifyEmails: next }); setNotifyEmails(next) }
    catch { setEmailErr("Couldn't save — check your permissions."); await load() }
    finally { setSavingEmails(false) }
  }
  useEffect(() => { load() }, [])

  const setClientFormat = async (c: ClientFmt, format: 'millstory' | 'noice') => {
    setClients(prev => prev.map(x => x.clientGstin === c.clientGstin ? { ...x, format } : x))  // optimistic
    try { await apiPut('/client-batch-format', { clientGstin: c.clientGstin, clientName: c.clientName, format }) }
    catch { await load() }  // revert to server truth on failure
  }

  const saveCarton = async (packSizeGrams: number, packsPerCarton: number) => {
    if (!(packSizeGrams > 0) || !(packsPerCarton > 0)) return
    await apiPut('/carton-config', { packSizeGrams, packsPerCarton })
    setNewCartonSize(''); setNewCartonPer('')
    await load()
  }
  const deleteCarton = async (packSizeGrams: number) => { await apiDelete(`/carton-config/${packSizeGrams}`); await load() }

  const saveSched = async () => {
    if (!sched) return
    await apiPatch('/admin/scheduling-config', sched)
    await load()
    alert('Scheduling settings saved.')
  }

  const saveInterval = async () => {
    if (interval === '' || Number(interval) < 1) return
    setSavingInterval(true)
    try {
      await apiPatch('/mill-runs/config', { millCheckIntervalMinutes: Number(interval) })
      setSavedInterval(Number(interval))
      setIntervalError(null)
    } catch {
      setIntervalError("Couldn't save — check your permissions.")
    } finally { setSavingInterval(false) }
  }

  const resetDemo = async () => {
    setResetting(true)
    try {
      await apiPost('/admin/reset-demo')
      setConfirm(null)
      alert('Demo reset to baseline. Reload any open tabs to see fresh jobs.')
    } catch {
      alert("Couldn't reset the demo — check your permissions and try again.")
    } finally { setResetting(false) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">System Admin (Plant Manager)</h1>
      <p className="text-xs text-gray-400 -mt-2">{user?.email}</p>

      {isDemo && (
        <div className="bg-indigo-50 border-l-4 border-l-indigo-400 rounded-lg p-4">
          <p className="font-semibold text-indigo-800">Demo tenant</p>
          <p className="text-xs text-gray-600 mt-1">
            Resets the demo to its scripted baseline — wipes everything you've clicked through and re-seeds the snapshot jobs, live jobs, challan and flags. Numbering restarts. Only affects the demo org.
          </p>
          <button onClick={() => setConfirm('resetdemo')} disabled={resetting}
            className="mt-2 w-full bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-medium disabled:opacity-50">
            {resetting ? 'Resetting…' : 'Reset demo data'}</button>
        </div>
      )}

      {confirm && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm">
          <p className="text-red-700">Reset the demo to baseline? Your current demo progress will be wiped.</p>
          <div className="grid grid-cols-2 gap-2 mt-2">
            <button onClick={resetDemo} disabled={resetting}
              className="bg-red-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">
              {resetting ? 'Resetting…' : 'Yes, proceed'}</button>
            <button onClick={() => setConfirm(null)} disabled={resetting} className="border rounded-lg py-2 text-sm disabled:opacity-50">Cancel</button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold">Mill check interval</p>
        <p className="text-xs text-gray-600">How often the floor-wide mill check fires (minutes). One alert covers all running mills.</p>
        <div className="flex gap-2 items-center">
          <input type="number" min={1} max={480} value={interval}
            onChange={e => setIntervalMin(e.target.value === '' ? '' : Number(e.target.value))}
            className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <span className="text-sm text-gray-500">minutes</span>
          <button onClick={saveInterval}
            disabled={savingInterval || interval === '' || Number(interval) < 1 || Number(interval) === savedInterval}
            className="ml-auto bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
            {savingInterval ? 'Saving…' : 'Save'}</button>
        </div>
        {intervalError && <p className="text-xs text-red-600">{intervalError}</p>}
        {savedInterval !== null && <p className="text-xs text-gray-400">Currently every {savedInterval} min.</p>}
      </div>

      {sched && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="font-semibold">Scheduling · lead times</p>
          <p className="text-xs text-gray-600 mt-1 mb-3">Working days before dispatch each stage is due. Drives backward-scheduled task due dates for new jobs.</p>

          <div className="flex items-center gap-3 border border-gray-200 rounded-lg p-2 mb-4">
            <div className="flex-1">
              <span className="block text-xs font-medium">Production run horizon</span>
              <span className="text-[11px] text-gray-500">Orders due within this many days fold into the current milling/sieving run; later orders show as “Coming up”.</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <input type="number" min={1} max={30} value={sched.runHorizonDays}
                onChange={(e) => setSched({ ...sched, runHorizonDays: Number(e.target.value) })}
                className="w-14 border border-gray-200 rounded text-center py-1" />
              <span className="text-xs text-gray-500">days</span>
            </div>
          </div>

          <div className="grid grid-cols-5 gap-2 mb-4">
            {(['milling', 'sieving', 'packing', 'dispatch', 'inbound'] as const).map((k) => (
              <label key={k} className="text-center border border-gray-200 rounded-lg p-2">
                <span className="block text-xs font-medium capitalize">{k}</span>
                <span className="text-gray-400">−</span>
                <input type="number" min={0} max={30} value={sched.leadTimeOffsetDays[k]}
                  onChange={(e) => setSched({ ...sched, leadTimeOffsetDays: { ...sched.leadTimeOffsetDays, [k]: Number(e.target.value) } })}
                  className="w-12 border border-gray-200 rounded text-center" />
              </label>
            ))}
          </div>

          <p className="text-xs font-medium mb-1">Weekly off-days</p>
          <div className="flex gap-1.5 mb-4 flex-wrap">
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => {
              const on = sched.weeklyOffDays.includes(i)
              return (
                <button key={d} onClick={() => setSched({ ...sched, weeklyOffDays: on ? sched.weeklyOffDays.filter((x) => x !== i) : [...sched.weeklyOffDays, i] })}
                  className={`px-3 py-1.5 rounded-lg text-xs border ${on ? 'bg-red-50 border-red-200 text-red-600 font-semibold' : 'bg-white border-gray-200 text-gray-500'}`}>{d}</button>
              )
            })}
          </div>

          <p className="text-xs font-medium mb-1">Holidays ({sched.holidays.length})</p>
          <div className="space-y-1 max-h-48 overflow-y-auto mb-2">
            {sched.holidays.slice().sort().map((h) => (
              <div key={h} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-1.5 text-sm">
                <span className="font-medium tabular-nums">{h}</span>
                <button onClick={() => setSched({ ...sched, holidays: sched.holidays.filter((x) => x !== h) })} className="ml-auto text-gray-400">✕</button>
              </div>
            ))}
            {sched.holidays.length === 0 && <p className="text-sm text-gray-400">None.</p>}
          </div>
          <div className="flex gap-2 mb-4">
            <input type="date" value={newHol} onChange={(e) => setNewHol(e.target.value)} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            <button onClick={() => { if (newHol && !sched.holidays.includes(newHol)) { setSched({ ...sched, holidays: [...sched.holidays, newHol] }); setNewHol('') } }}
              className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 text-sm">+ Add</button>
          </div>

          <button onClick={saveSched} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Save scheduling settings</button>
        </div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Purchase-order email notifications</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">These addresses are emailed when a PO is raised for approval, when it is approved, and when stock is received. Applies to every inventory type (consumables, raw, packing, intermediate, white-label). Empty ⇒ no emails are sent.</p>
        <div className="space-y-1.5 mb-3">
          {notifyEmails.map(e => (
            <div key={e} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="truncate">{e}</span>
              <button onClick={() => saveEmails(notifyEmails.filter(x => x !== e))} disabled={savingEmails}
                className="ml-auto text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {notifyEmails.length === 0 && <p className="text-sm text-gray-400">No recipients — PO emails are off.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="email" placeholder="name@company.com" value={newEmail}
            onChange={e => { setNewEmail(e.target.value); setEmailErr(null) }}
            onKeyDown={e => { if (e.key === 'Enter') addEmail() }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={addEmail} disabled={savingEmails}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">
            {savingEmails ? 'Saving…' : '+ Add'}</button>
        </div>
        {emailErr && <p className="text-xs text-red-600 mt-1">{emailErr}</p>}
      </div>

      {/* Accounts: defaults + internal digest recipients */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="font-semibold">Accounts — receivables &amp; payables</p>
        <p className="text-xs text-gray-600">Default payment terms used when a client/vendor hasn't set their own, and who receives the daily internal AR/AP digest (money coming in + money due out).</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Default receivable terms (days)
            <input type="number" min={0} max={365} value={defaults.receivable}
              onChange={e => setDefaults(d => ({ ...d, receivable: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <label className="text-xs text-gray-500">Default payable terms (days)
            <input type="number" min={0} max={365} value={defaults.payable}
              onChange={e => setDefaults(d => ({ ...d, payable: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
        </div>
        <button onClick={() => saveFinance(financeEmails, defaults.receivable, defaults.payable)} disabled={savingFinance}
          className="w-full bg-gray-900 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
          {savingFinance ? 'Saving…' : 'Save default terms'}</button>
        <p className="text-xs font-medium text-gray-600 mt-1">Internal AR/AP digest recipients</p>
        <div className="space-y-1.5">
          {financeEmails.map(e => (
            <div key={e} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="truncate">{e}</span>
              <button onClick={() => saveFinance(financeEmails.filter(x => x !== e), defaults.receivable, defaults.payable)} disabled={savingFinance} className="ml-auto text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {financeEmails.length === 0 && <p className="text-sm text-gray-400">No recipients — the internal digest is off.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="email" placeholder="finance@millstory.in" value={newFinanceEmail}
            onChange={e => setNewFinanceEmail(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { const v = newFinanceEmail.trim().toLowerCase(); if (EMAIL_RE.test(v) && !financeEmails.includes(v)) { setNewFinanceEmail(''); saveFinance([...financeEmails, v], defaults.receivable, defaults.payable) } } }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={() => { const v = newFinanceEmail.trim().toLowerCase(); if (EMAIL_RE.test(v) && !financeEmails.includes(v)) { setNewFinanceEmail(''); saveFinance([...financeEmails, v], defaults.receivable, defaults.payable) } }}
            disabled={savingFinance} className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
      </div>

      {/* Per-client AR terms */}
      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Client payment terms · Accounts Receivable</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Net days from dispatch each client pays, and an optional billing email. Tick "email client" to send that client a reminder digest (only if a billing email is set).</p>
        <div className="space-y-2">
          {clientTerms.map(c => (
            <div key={c.clientGstin} className="border-t first:border-t-0 pt-2 first:pt-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-gray-800 truncate">{c.clientName || c.clientGstin}</span>
                <span className="text-[11px] text-gray-400 truncate">{c.clientGstin}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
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

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Packs per carton · by pack size</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Drives the packer's carton reconciliation warning at Box &amp; Carton.</p>
        <div className="space-y-1.5 mb-3">
          {cartons.map(c => (
            <div key={c.packSizeGrams} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="font-medium tabular-nums w-20">{c.packSizeGrams} g</span>
              <span className="text-gray-500">→</span>
              <span className="tabular-nums">{c.packsPerCarton} / carton</span>
              <button onClick={() => deleteCarton(c.packSizeGrams)} className="ml-auto text-gray-400">✕</button>
            </div>
          ))}
          {cartons.length === 0 && <p className="text-sm text-gray-400">None configured.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="number" min={1} placeholder="pack g" value={newCartonSize}
            onChange={e => setNewCartonSize(e.target.value === '' ? '' : Number(e.target.value))}
            className="w-24 border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
          <input type="number" min={1} placeholder="per carton" value={newCartonPer}
            onChange={e => setNewCartonPer(e.target.value === '' ? '' : Number(e.target.value))}
            className="w-24 border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
          <button onClick={() => saveCarton(Number(newCartonSize), Number(newCartonPer))}
            disabled={!(Number(newCartonSize) > 0) || !(Number(newCartonPer) > 0)}
            className="ml-auto bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add / update</button>
        </div>
      </div>
    </div>
  )
}
