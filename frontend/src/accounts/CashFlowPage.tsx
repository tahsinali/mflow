import { useCallback, useEffect, useState } from 'react'
import {
  fetchCashflow, fetchReceivables, fetchPayables, settleEntry, unsettleEntry, setOpeningBalance,
  type Cashflow, type AccountEntryRow,
} from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const fmtDate = (s?: string) => s ? new Date(s).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—'
const num = (n: number) => (Number(n) || 0).toLocaleString('en-IN')

// The reference line under a ledger entry. Receivables show real dispatch context (date + quantity)
// and the customer PO numbers the shipment fulfilled, instead of the bare challan number. Payables
// keep their PO number (source.ref). Falls back to source.ref if a challan join produced nothing.
function entryRef(e: AccountEntryRow): string {
  const d = e.dispatch
  if (e.type === 'receivable' && d) {
    const qty: string[] = []
    if (d.units) qty.push(`${num(d.units)} units`)
    if (d.weightKg) qty.push(`${num(d.weightKg)} kg`)
    else if (d.cartons) qty.push(`${num(d.cartons)} cartons`)
    const parts = [
      d.invoiceNo ? `Invoice ${d.invoiceNo}` : null,
      d.dispatchedAt ? `Dispatched ${fmtDate(d.dispatchedAt)}` : null,
      qty.length ? qty.join(', ') : null,
      d.poNumbers.length ? `PO ${d.poNumbers.join(', ')}` : null,
    ].filter(Boolean)
    if (parts.length) return parts.join(' · ')
  }
  return e.source?.ref ?? '—'
}
const weekLabel = (iso: string) => {
  const d = new Date(iso)
  const now = new Date()
  const startOfWeek = new Date(now); startOfWeek.setDate(now.getDate() - ((now.getDay() + 6) % 7)); startOfWeek.setHours(0, 0, 0, 0)
  if (d.getTime() <= startOfWeek.getTime()) return 'This week'
  return `Week of ${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}`
}

// Plant-manager cash-flow view: weekly money-in/out timeline with a projected running balance, plus
// outstanding receivables/payables with mark-paid. Pure ₹ — the API 403s for non-plant-managers.
export default function CashFlowPage() {
  const [cf, setCf] = useState<Cashflow | null>(null)
  const [receivables, setReceivables] = useState<AccountEntryRow[]>([])
  const [payables, setPayables] = useState<AccountEntryRow[]>([])
  const [tab, setTab] = useState<'receivable' | 'payable'>('receivable')
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [balInput, setBalInput] = useState('')
  const [savingBal, setSavingBal] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    setErr(null)
    try {
      const [c, r, p] = await Promise.all([fetchCashflow(8), fetchReceivables(), fetchPayables()])
      setCf(c); setReceivables(r.entries); setPayables(p.entries); setBalInput(String(c.openingBalance ?? 0))
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message) ? "Cash Flow is visible to the plant manager only." : 'Failed to load.')
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const saveBalance = async () => {
    setSavingBal(true)
    try { await setOpeningBalance(Number(balInput) || 0); await load() } catch { /* keep */ } finally { setSavingBal(false) }
  }
  const toggle = async (e: AccountEntryRow) => {
    setBusy(e._id)
    try { await (e.status === 'settled' ? unsettleEntry(e._id) : settleEntry(e._id)); await load() }
    catch { /* keep */ } finally { setBusy(null) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto"><h1 className="font-semibold text-gray-900">Cash Flow</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  const rows = tab === 'receivable' ? receivables : payables

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Cash Flow</h1>

      {/* Snapshot */}
      {cf && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Stat label="Owed to us (AR)" value={rupees(cf.totals.arOutstanding)} tone="green" />
          <Stat label="We owe (AP due)" value={rupees(cf.totals.apDue)} tone="red" />
          <Stat label="Committed (awaiting receipt)" value={rupees(cf.committed)} tone="gray" />
          <Stat label="Overdue in / out" value={`${rupees(cf.overdue.in)} / ${rupees(cf.overdue.out)}`} tone="amber" />
        </div>
      )}

      {/* Current cash anchor */}
      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-sm font-medium text-gray-700">Current cash on hand</p>
        <p className="text-xs text-gray-400 mb-2">As of {cf ? fmtDate(cf.asOf) : '—'} — resets to today each time you save. Enter your actual bank + cash total now; expenses logged afterward are subtracted below automatically, so don't deduct them yourself.</p>
        <div className="flex gap-2 items-center">
          <span className="text-gray-500">₹</span>
          <input type="number" value={balInput} onChange={e => setBalInput(e.target.value)}
            className="w-40 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums" />
          <button onClick={saveBalance} disabled={savingBal}
            className="bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40">
            {savingBal ? 'Saving…' : 'Save'}</button>
        </div>
        {cf && cf.expenseSpentSinceAnchor > 0 && (
          <div className="mt-3 pt-3 border-t border-gray-100 text-sm space-y-0.5">
            <div className="flex justify-between text-gray-500">
              <span>Less business-account expenses since {fmtDate(cf.asOf)}</span>
              <span className="tabular-nums text-red-700">− {rupees(cf.expenseSpentSinceAnchor)}</span>
            </div>
            <div className="flex justify-between font-semibold text-gray-900">
              <span>Current cash</span>
              <span className="tabular-nums">{rupees(cf.currentBalance)}</span>
            </div>
          </div>
        )}
      </div>

      {/* Weekly timeline */}
      {cf && (
        <div className="bg-white rounded-lg shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100"><p className="text-sm font-medium text-gray-700">Next 8 weeks · money in vs out</p></div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="bg-gray-50 text-xs text-gray-500">
                <th className="text-left px-4 py-2 font-medium">Week</th>
                <th className="text-right px-3 py-2 font-medium">In</th>
                <th className="text-right px-3 py-2 font-medium">Out</th>
                <th className="text-right px-3 py-2 font-medium">Net</th>
                <th className="text-right px-4 py-2 font-medium">Running</th>
              </tr></thead>
              <tbody>
                <tr className="border-t border-gray-100 text-gray-500">
                  <td className="px-4 py-2 font-medium text-amber-700">Overdue</td>
                  <td className="px-3 py-2 text-right tabular-nums text-green-700">{rupees(cf.overdue.in)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-red-700">{rupees(cf.overdue.out)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">—</td>
                  <td className="px-4 py-2 text-right tabular-nums">—</td>
                </tr>
                {cf.weeks.map((w) => (
                  <tr key={w.weekStart} className="border-t border-gray-100">
                    <td className="px-4 py-2 text-gray-700">{weekLabel(w.weekStart)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-green-700">{w.in ? rupees(w.in) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-red-700">{w.out ? rupees(w.out) : '—'}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${w.net < 0 ? 'text-red-700' : 'text-gray-700'}`}>{w.net ? rupees(w.net) : '—'}</td>
                    <td className={`px-4 py-2 text-right tabular-nums font-medium ${w.running < 0 ? 'text-red-700 bg-red-50' : 'text-gray-900'}`}>{rupees(w.running)}{w.running < 0 ? ' ⚠️' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Lists */}
      <div className="bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="flex border-b border-gray-100">
          {(['receivable', 'payable'] as const).map(t => (
            <button key={t} onClick={() => setTab(t)}
              className={`flex-1 px-4 py-2.5 text-sm font-medium ${tab === t ? 'text-gray-900 border-b-2 border-gray-900' : 'text-gray-400'}`}>
              {t === 'receivable' ? 'Receivables (money in)' : 'Payables (money out)'}</button>
          ))}
        </div>
        <div className="divide-y divide-gray-100">
          {rows.length === 0 && <p className="px-4 py-6 text-sm text-gray-400 text-center">Nothing here yet.</p>}
          {rows.map(e => (
            <div key={e._id} className="px-4 py-2.5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-gray-800 truncate">
                  {e.party?.name || e.party?.gstin || '—'}
                  {e.source?.kind === 'grn_credit' && <span className="ml-1.5 text-[10px] font-medium text-amber-700 bg-amber-50 border border-amber-100 rounded px-1 py-0.5">GRN credit</span>}
                </p>
                <p className="text-[11px] text-gray-400">
                  {entryRef(e)} · {rupees(e.amount)}
                  {e.status === 'committed' ? ' · committed (awaiting receipt)' : e.dueDate ? ` · due ${fmtDate(e.dueDate)}` : ''}
                  {e.status === 'settled' ? ' · settled' : ''}
                  {e.status === 'open' && e.dueDate && new Date(e.dueDate) < new Date() ? ' · OVERDUE' : ''}
                </p>
              </div>
              {e.status !== 'committed' && (
                <button onClick={() => toggle(e)} disabled={busy === e._id}
                  className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${e.status === 'settled' ? 'border border-gray-200 text-gray-600' : 'bg-teal-600 text-white'}`}>
                  {busy === e._id ? '…' : e.status === 'settled' ? 'Undo' : (e.source?.kind === 'grn_credit' ? 'Mark applied' : e.type === 'receivable' ? 'Mark received' : 'Mark paid')}</button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone: 'green' | 'red' | 'amber' | 'gray' }) {
  const c = tone === 'green' ? 'text-green-700' : tone === 'red' ? 'text-red-700' : tone === 'amber' ? 'text-amber-700' : 'text-gray-700'
  return (
    <div className="bg-white rounded-lg p-3 shadow-sm">
      <p className="text-[11px] text-gray-400 leading-tight">{label}</p>
      <p className={`text-base font-semibold tabular-nums ${c}`}>{value}</p>
    </div>
  )
}
