import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiPut, apiDelete } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { getPositionSafe } from '../attendance/api'

// Detailed-P&L line a category feeds (mirrors backend services/pnlLines.ts MIS_LINE_KEYS).
const MIS_LINE_OPTIONS: { key: string; label: string }[] = [
  { key: 'contract_labour', label: 'Contract Labour (ad-hoc)' },
  { key: 'inward_logistics', label: 'Logistics (Inward)' },
  { key: 'electricity', label: 'Electric Bill' },
  { key: 'rent_utilities', label: 'Rent & Utilities' },
  { key: 'repairs_maint', label: 'Repair & Maintenance' },
  { key: 'outward_logistics', label: 'Logistics (Outward)' },
  { key: 'brand_building', label: 'Brand Building' },
  { key: 'marketplace_ads', label: 'Marketplace Advertisement' },
  { key: 'management_salary', label: 'Salary (incl. directors)' },
  { key: 'consulting', label: 'Consulting' },
  { key: 'office_expenses', label: 'Office Expenses' },
  { key: 'testing_analysis', label: 'Testing & Analysis' },
  { key: 'sga_others', label: 'Others (SG&A)' },
  { key: 'excluded', label: 'Excluded — not in P&L (intentional)' },
]

type Sched = { leadTimeOffsetDays: { milling: number; sieving: number; packing: number; dispatch: number; inbound: number }; weeklyOffDays: number[]; holidays: string[]; runHorizonDays: number; expiryWarnDays: number; millingVarianceThresholdPct: number }
type Carton = { packSizeGrams: number; packsPerCarton: number }
type Attendance = {
  enabled: boolean; lat: number | null; lng: number | null; radiusM: number; minAccuracyM: number
  shiftStartMinutes: number; shiftEndMinutes: number; arrivalGraceMinutes: number
  otThresholdMinutes: number; enforceRadius: boolean; requireLocation: boolean
  absenceDivisor: number; otMultiplier: number
}
const ATT_DEFAULTS: Attendance = {
  enabled: false, lat: null, lng: null, radiusM: 200, minAccuracyM: 500,
  shiftStartMinutes: 540, shiftEndMinutes: 1080, arrivalGraceMinutes: 15,
  otThresholdMinutes: 30, enforceRadius: true, requireLocation: true,
  absenceDivisor: 26, otMultiplier: 1.5,
}
const minToHHMM = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const hhmmToMin = (s: string) => {
  const [h, m] = s.split(':').map(Number)
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : 0
}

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
  const [cartons, setCartons] = useState<Carton[]>([])
  const [newCartonSize, setNewCartonSize] = useState<number | ''>('')
  const [newCartonPer, setNewCartonPer] = useState<number | ''>('')
  const [notifyEmails, setNotifyEmails] = useState<string[]>([])
  const [newEmail, setNewEmail] = useState('')
  const [savingEmails, setSavingEmails] = useState(false)
  const [emailErr, setEmailErr] = useState<string | null>(null)
  // Accounts receivable/payable defaults + internal digest recipients (per-client terms now live in
  // the Client Setup page).
  const [financeEmails, setFinanceEmails] = useState<string[]>([])
  const [newFinanceEmail, setNewFinanceEmail] = useState('')
  const [savingFinance, setSavingFinance] = useState(false)
  const [defaults, setDefaults] = useState<{ receivable: number; payable: number }>({ receivable: 0, payable: 0 })
  // Per-payment payable due-date alert recipients (T-1 + T-0), on top of the digest recipients.
  const [payableAlertEmails, setPayableAlertEmails] = useState<string[]>([])
  const [newPayableEmail, setNewPayableEmail] = useState('')
  const [savingPayable, setSavingPayable] = useState(false)
  // Reimbursements: accounting mailbox for workflow notifications + configurable expense categories.
  const [accountingEmail, setAccountingEmail] = useState('')
  const [savingAccounting, setSavingAccounting] = useState(false)
  const [expenseCategories, setExpenseCategories] = useState<{ key: string; label: string; active: boolean; usableFor?: string[]; costType?: string; misLine?: string; isTransfer?: boolean; activity?: string }[]>([])
  const [newCategory, setNewCategory] = useState('')
  const [newCategoryMisLine, setNewCategoryMisLine] = useState('')   // required MIS-line pick before a category can be created
  const [savingCategories, setSavingCategories] = useState(false)
  // Bank statements: income categories mirror expense categories, minus usableFor/costType.
  const [incomeCategories, setIncomeCategories] = useState<{ key: string; label: string; active: boolean; isTransfer?: boolean; activity?: string }[]>([])
  const [newIncomeCategory, setNewIncomeCategory] = useState('')
  const [savingIncomeCategories, setSavingIncomeCategories] = useState(false)

  // Bank accounts: declared once, then picked from a dropdown when uploading a statement so the
  // same account always resolves to the same label (prevents duplicate same-month statements).
  const [bankAccounts, setBankAccounts] = useState<{ label: string; active: boolean }[]>([])
  const [newBankAccount, setNewBankAccount] = useState('')
  const [savingBankAccounts, setSavingBankAccounts] = useState(false)
  const [inboundGrn, setInboundGrn] = useState<{ enabled: boolean; address: string; allowedSenders: string[]; xlsxSenders: string[] }>({ enabled: false, address: '', allowedSenders: [], xlsxSenders: [] })
  const [newInboundSender, setNewInboundSender] = useState('')
  const [savingInbound, setSavingInbound] = useState(false)
  const [inboundErr, setInboundErr] = useState<string | null>(null)
  const [inboundPo, setInboundPo] = useState<{ enabled: boolean; address: string; allowedSenders: string[]; bufferMinutes: number }>({ enabled: false, address: '', allowedSenders: [], bufferMinutes: 60 })
  const [newInboundPoSender, setNewInboundPoSender] = useState('')
  const [savingInboundPo, setSavingInboundPo] = useState(false)
  const [inboundPoErr, setInboundPoErr] = useState<string | null>(null)
  const [att, setAtt] = useState<Attendance>(ATT_DEFAULTS)
  const [savingAtt, setSavingAtt] = useState(false)
  const [attErr, setAttErr] = useState<string | null>(null)
  const [attSaved, setAttSaved] = useState(false)

  const load = async () => {
    const cfg = await apiGet<{ millCheckIntervalMinutes: number }>('/mill-runs/config')
    setSavedInterval(cfg.millCheckIntervalMinutes)
    setIntervalMin(cfg.millCheckIntervalMinutes)
    const sc = await apiGet<Sched & { poNotifyEmails?: string[]; financeNotifyEmails?: string[]; payableAlertEmails?: string[]; accountingEmail?: string; expenseCategories?: { key: string; label: string; active: boolean; usableFor?: string[]; costType?: string; misLine?: string; isTransfer?: boolean; activity?: string }[]; incomeCategories?: { key: string; label: string; active: boolean; isTransfer?: boolean; activity?: string }[]; bankAccounts?: { label: string; active: boolean }[]; defaultReceivableTermsDays?: number; defaultPayableTermsDays?: number; inboundGrn?: { enabled: boolean; address: string; allowedSenders: string[]; xlsxSenders?: string[] }; inboundPo?: { enabled: boolean; address: string; allowedSenders: string[]; bufferMinutes?: number }; attendance?: Partial<Attendance> }>('/admin/scheduling-config')
    setSched(sc)
    setNotifyEmails(sc.poNotifyEmails ?? [])
    setFinanceEmails(sc.financeNotifyEmails ?? [])
    setPayableAlertEmails(sc.payableAlertEmails ?? [])
    setAccountingEmail(sc.accountingEmail ?? '')
    setExpenseCategories(sc.expenseCategories ?? [])
    setIncomeCategories(sc.incomeCategories ?? [])
    setBankAccounts(sc.bankAccounts ?? [])
    setInboundGrn({ enabled: sc.inboundGrn?.enabled ?? false, address: sc.inboundGrn?.address ?? '', allowedSenders: sc.inboundGrn?.allowedSenders ?? [], xlsxSenders: sc.inboundGrn?.xlsxSenders ?? [] })
    setInboundPo({ enabled: sc.inboundPo?.enabled ?? false, address: sc.inboundPo?.address ?? '', allowedSenders: sc.inboundPo?.allowedSenders ?? [], bufferMinutes: sc.inboundPo?.bufferMinutes ?? 60 })
    setAtt({ ...ATT_DEFAULTS, ...(sc.attendance ?? {}) })
    setDefaults({ receivable: sc.defaultReceivableTermsDays ?? 0, payable: sc.defaultPayableTermsDays ?? 0 })
    setCartons((await apiGet<{ items: Carton[] }>('/carton-config')).items)
  }

  const saveFinance = async (emails: string[], recv: number, pay: number) => {
    setSavingFinance(true)
    try { await apiPatch('/admin/scheduling-config', { financeNotifyEmails: emails, defaultReceivableTermsDays: recv, defaultPayableTermsDays: pay }); setFinanceEmails(emails); setDefaults({ receivable: recv, payable: pay }) }
    catch { await load() }
    finally { setSavingFinance(false) }
  }

  const savePayableAlerts = async (emails: string[]) => {
    setSavingPayable(true)
    try { await apiPatch('/admin/scheduling-config', { payableAlertEmails: emails }); setPayableAlertEmails(emails) }
    catch { await load() }
    finally { setSavingPayable(false) }
  }

  const saveAccountingEmail = async (email: string) => {
    setSavingAccounting(true)
    try { await apiPatch('/admin/scheduling-config', { accountingEmail: email }); setAccountingEmail(email) }
    catch { await load() }
    finally { setSavingAccounting(false) }
  }

  const saveCategories = async (cats: { key: string; label: string; active: boolean; usableFor?: string[]; costType?: string; misLine?: string; isTransfer?: boolean; activity?: string }[]) => {
    setSavingCategories(true)
    try { await apiPatch('/admin/scheduling-config', { expenseCategories: cats }); setExpenseCategories(cats) }
    catch { await load() }
    finally { setSavingCategories(false) }
  }
  const addCategory = () => {
    const label = newCategory.trim()
    if (!label || !newCategoryMisLine) return   // MIS line is a required, conscious pick at definition
    if (expenseCategories.some(c => c.label.toLowerCase() === label.toLowerCase())) { setNewCategory(''); setNewCategoryMisLine(''); return }
    setNewCategory(''); setNewCategoryMisLine('')
    saveCategories([...expenseCategories, { key: '', label, active: true, misLine: newCategoryMisLine }])
  }

  const saveIncomeCategories = async (cats: { key: string; label: string; active: boolean; isTransfer?: boolean; activity?: string }[]) => {
    setSavingIncomeCategories(true)
    try { await apiPatch('/admin/scheduling-config', { incomeCategories: cats }); setIncomeCategories(cats) }
    catch { await load() }
    finally { setSavingIncomeCategories(false) }
  }
  const addIncomeCategory = () => {
    const label = newIncomeCategory.trim()
    if (!label) return
    if (incomeCategories.some(c => c.label.toLowerCase() === label.toLowerCase())) { setNewIncomeCategory(''); return }
    setNewIncomeCategory('')
    saveIncomeCategories([...incomeCategories, { key: '', label, active: true }])
  }

  const saveBankAccounts = async (accts: { label: string; active: boolean }[]) => {
    setSavingBankAccounts(true)
    try { await apiPatch('/admin/scheduling-config', { bankAccounts: accts }); setBankAccounts(accts) }
    catch { await load() }
    finally { setSavingBankAccounts(false) }
  }
  const addBankAccount = () => {
    const label = newBankAccount.trim()
    if (!label) return
    if (bankAccounts.some(a => a.label.toLowerCase() === label.toLowerCase())) { setNewBankAccount(''); return }
    setNewBankAccount('')
    saveBankAccounts([...bankAccounts, { label, active: true }])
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

  // Inbound GRN by email. An allowlist entry is a full address (jo@acme.com) or a whole domain (@acme.com).
  const SENDER_RE = /^(@[^\s@]+\.[^\s@]+|[^\s@]+@[^\s@]+\.[^\s@]+)$/
  const saveInboundGrn = async (next: { enabled: boolean; address: string; allowedSenders: string[]; xlsxSenders: string[] }) => {
    setSavingInbound(true); setInboundErr(null)
    try { await apiPatch('/admin/scheduling-config', { inboundGrn: next }); setInboundGrn(next) }
    catch { setInboundErr("Couldn't save — check the address and senders."); await load() }
    finally { setSavingInbound(false) }
  }
  const addInboundSender = () => {
    const v = newInboundSender.trim().toLowerCase()
    if (!SENDER_RE.test(v)) { setInboundErr('Enter a full email (jo@acme.com) or a domain (@acme.com).'); return }
    if (inboundGrn.allowedSenders.includes(v)) { setNewInboundSender(''); return }
    setNewInboundSender('')
    saveInboundGrn({ ...inboundGrn, allowedSenders: [...inboundGrn.allowedSenders, v] })
  }

  // Inbound PO by email — mirrors inbound GRN. The allowlist is the FORWARDING mailbox (you forward the
  // client PO); the client's identity is read from the parsed PDF. bufferMinutes is the grouping window.
  const saveInboundPo = async (next: { enabled: boolean; address: string; allowedSenders: string[]; bufferMinutes: number }) => {
    setSavingInboundPo(true); setInboundPoErr(null)
    try { await apiPatch('/admin/scheduling-config', { inboundPo: next }); setInboundPo(next) }
    catch { setInboundPoErr("Couldn't save — check the address, senders, and window."); await load() }
    finally { setSavingInboundPo(false) }
  }
  const addInboundPoSender = () => {
    const v = newInboundPoSender.trim().toLowerCase()
    if (!SENDER_RE.test(v)) { setInboundPoErr('Enter a full email (jo@acme.com) or a domain (@acme.com).'); return }
    if (inboundPo.allowedSenders.includes(v)) { setNewInboundPoSender(''); return }
    setNewInboundPoSender('')
    saveInboundPo({ ...inboundPo, allowedSenders: [...inboundPo.allowedSenders, v] })
  }

  // Geo-fenced attendance. Saved as one block behind an explicit button rather than per-field
  // autosave: the fence centre and radius only make sense together, and a half-applied fence would
  // silently start classifying real punches.
  const saveAttendance = async () => {
    setSavingAtt(true); setAttErr(null); setAttSaved(false)
    try {
      await apiPatch('/admin/scheduling-config', { attendance: att })
      setAttSaved(true)
      setTimeout(() => setAttSaved(false), 3000)
    } catch {
      setAttErr('Could not save — check the latitude, longitude and radius.')
      await load()
    } finally { setSavingAtt(false) }
  }

  useEffect(() => { load() }, [])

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

          <div className="flex items-center gap-3 border border-gray-200 rounded-lg p-2 mb-4">
            <div className="flex-1">
              <span className="block text-xs font-medium">Expiring-soon window</span>
              <span className="text-[11px] text-gray-500">A lot within this many days of its expiry shows amber on stock pages. Expired lots are hard-blocked from consumption regardless.</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <input type="number" min={1} max={365} value={sched.expiryWarnDays}
                onChange={(e) => setSched({ ...sched, expiryWarnDays: Number(e.target.value) })}
                className="w-14 border border-gray-200 rounded text-center py-1" />
              <span className="text-xs text-gray-500">days</span>
            </div>
          </div>

          <div className="flex items-center gap-3 border border-gray-200 rounded-lg p-2 mb-4">
            <div className="flex-1">
              <span className="block text-xs font-medium">Milling variance alert threshold</span>
              <span className="text-[11px] text-gray-500">When a day's actual milled output misses its committed target by at least this % (and at least 100kg), plant/ops managers get emailed.</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <input type="number" min={1} max={100} value={sched.millingVarianceThresholdPct}
                onChange={(e) => setSched({ ...sched, millingVarianceThresholdPct: Number(e.target.value) })}
                className="w-14 border border-gray-200 rounded text-center py-1" />
              <span className="text-xs text-gray-500">%</span>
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

        <p className="text-xs font-medium text-gray-600 mt-3">Payment due-date alert recipients</p>
        <p className="text-xs text-gray-500">A direct email per vendor payment, the day before and on the day it's due. Goes to the digest recipients above plus anyone here (e.g. accounting@millstory.in).</p>
        <div className="space-y-1.5">
          {payableAlertEmails.map(e => (
            <div key={e} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="truncate">{e}</span>
              <button onClick={() => savePayableAlerts(payableAlertEmails.filter(x => x !== e))} disabled={savingPayable} className="ml-auto text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {payableAlertEmails.length === 0 && <p className="text-sm text-gray-400">No extra recipients — alerts still go to the digest recipients above.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="email" placeholder="accounting@millstory.in" value={newPayableEmail}
            onChange={e => setNewPayableEmail(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { const v = newPayableEmail.trim().toLowerCase(); if (EMAIL_RE.test(v) && !payableAlertEmails.includes(v)) { setNewPayableEmail(''); savePayableAlerts([...payableAlertEmails, v]) } } }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={() => { const v = newPayableEmail.trim().toLowerCase(); if (EMAIL_RE.test(v) && !payableAlertEmails.includes(v)) { setNewPayableEmail(''); savePayableAlerts([...payableAlertEmails, v]) } }}
            disabled={savingPayable} className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="font-semibold">Reimbursements</p>

        <div>
          <p className="text-xs font-medium text-gray-600">Accounting messages email</p>
          <p className="text-xs text-gray-500 mb-1.5">Where reimbursement notifications go (submitted, approved, paid). Leave blank to skip accounting copies.</p>
          <div className="flex gap-2 items-center">
            <input type="email" placeholder="accounting@millstory.in" value={accountingEmail}
              onChange={e => setAccountingEmail(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { const v = accountingEmail.trim().toLowerCase(); if (v === '' || EMAIL_RE.test(v)) saveAccountingEmail(v) } }}
              className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
            <button onClick={() => { const v = accountingEmail.trim().toLowerCase(); if (v === '' || EMAIL_RE.test(v)) saveAccountingEmail(v) }}
              disabled={savingAccounting}
              className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">
              {savingAccounting ? 'Saving…' : 'Save'}</button>
          </div>
          {accountingEmail.trim() !== '' && !EMAIL_RE.test(accountingEmail.trim().toLowerCase()) && (
            <p className="text-xs text-red-600 mt-1">Enter a valid email address.</p>
          )}
        </div>

        <div>
          <p className="text-xs font-medium text-gray-600">Expenses &amp; Reimbursement Categories</p>
          <p className="text-xs text-gray-500 mb-1.5">Shared by Expenses and Reimbursements. Set where each is usable, its cost type, and which <b>P&amp;L (MIS) line</b> it feeds — spend on a category with no MIS line is dropped from the P&amp;L. Deactivate to hide from new entries without losing history.</p>
          <div className="space-y-1.5 mb-2">
            {expenseCategories.map((c, i) => {
              const usable = c.usableFor && c.usableFor.length ? c.usableFor : ['expense', 'reimbursement']
              const patch = (p: Partial<typeof c>) => saveCategories(expenseCategories.map((x, j) => j === i ? { ...x, ...p } : x))
              const toggleUse = (k: string) => patch({ usableFor: usable.includes(k) ? usable.filter(u => u !== k) : [...usable, k] })
              return (
                <div key={c.key || i} className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className={`truncate ${c.active ? '' : 'text-gray-400 line-through'}`}>{c.label}</span>
                    <button onClick={() => patch({ active: !c.active })}
                      disabled={savingCategories} className="ml-auto text-xs text-gray-500 hover:text-gray-800 disabled:opacity-40">
                      {c.active ? 'Deactivate' : 'Activate'}
                    </button>
                    <button onClick={() => saveCategories(expenseCategories.filter((_, j) => j !== i))}
                      disabled={savingCategories} className="text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
                  </div>
                  <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                    {[['expense', 'Expense'], ['reimbursement', 'Reimb']].map(([k, lbl]) => (
                      <button key={k} onClick={() => toggleUse(k)} disabled={savingCategories}
                        className={`text-xs px-2 py-0.5 rounded-full border disabled:opacity-40 ${usable.includes(k) ? 'bg-blue-50 border-blue-300 text-blue-700' : 'border-gray-200 text-gray-400'}`}>
                        {lbl}
                      </button>
                    ))}
                    <label className="flex items-center gap-1 text-xs text-gray-500 ml-1">
                      <input type="checkbox" checked={!!c.isTransfer} disabled={savingCategories}
                        onChange={e => patch({ isTransfer: e.target.checked })} />
                      Transfer
                    </label>
                    <select value={c.costType ?? 'overhead'} onChange={e => patch({ costType: e.target.value })} disabled={savingCategories}
                      className="ml-auto text-xs border border-gray-200 rounded px-1.5 py-0.5 bg-white text-gray-600">
                      <option value="direct">Direct (per-client)</option>
                      <option value="overhead">Overhead</option>
                      <option value="excluded">Excluded</option>
                    </select>
                    <select value={c.misLine ?? ''} onChange={e => patch({ misLine: e.target.value })} disabled={savingCategories}
                      title="P&L line (detailed MIS) this category feeds"
                      className={`text-xs border rounded px-1.5 py-0.5 bg-white ${c.misLine ? 'border-gray-200 text-gray-600' : 'border-rose-400 text-rose-600 ring-1 ring-rose-300'}`}>
                      <option value="" disabled>— choose MIS line —</option>
                      {MIS_LINE_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
                    </select>
                    <select value={c.activity ?? 'operating'} onChange={e => patch({ activity: e.target.value })} disabled={savingCategories}
                      title="Cash Flow Statement section this category feeds"
                      className="text-xs border border-gray-200 rounded px-1.5 py-0.5 bg-white text-gray-600">
                      <option value="operating">Operating</option>
                      <option value="investing">Investing</option>
                      <option value="financing">Financing</option>
                    </select>
                  </div>
                </div>
              )
            })}
            {expenseCategories.length === 0 && <p className="text-sm text-gray-400">None configured.</p>}
          </div>
          <div className="flex gap-2 items-center">
            <input type="text" placeholder="e.g. Lodging" value={newCategory}
              onChange={e => setNewCategory(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') addCategory() }}
              className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
            <select value={newCategoryMisLine} onChange={e => setNewCategoryMisLine(e.target.value)} disabled={savingCategories}
              title="P&L line this category feeds — required"
              className={`text-sm border rounded-lg px-2 py-1.5 bg-white ${newCategoryMisLine ? 'border-gray-200 text-gray-700' : 'border-rose-300 text-rose-600'}`}>
              <option value="" disabled>— MIS line (required) —</option>
              {MIS_LINE_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
            <button onClick={addCategory} disabled={savingCategories || !newCategory.trim() || !newCategoryMisLine}
              className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
          </div>
        </div>

        <RecurringTemplatesManager />
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Income categories</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Used to tag bank-statement credit lines. Mark inter-account transfers so they're excluded from net income. Deactivate to hide from new entries without losing history.</p>
        <div className="space-y-1.5 mb-2">
          {incomeCategories.map((c, i) => {
            const patch = (p: Partial<typeof c>) => saveIncomeCategories(incomeCategories.map((x, j) => j === i ? { ...x, ...p } : x))
            return (
              <div key={c.key || i} className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
                <div className="flex items-center gap-2">
                  <span className={`truncate ${c.active ? '' : 'text-gray-400 line-through'}`}>{c.label}</span>
                  <button onClick={() => patch({ active: !c.active })}
                    disabled={savingIncomeCategories} className="ml-auto text-xs text-gray-500 hover:text-gray-800 disabled:opacity-40">
                    {c.active ? 'Deactivate' : 'Activate'}
                  </button>
                  <button onClick={() => saveIncomeCategories(incomeCategories.filter((_, j) => j !== i))}
                    disabled={savingIncomeCategories} className="text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
                </div>
                <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                  <label className="flex items-center gap-1 text-xs text-gray-500">
                    <input type="checkbox" checked={!!c.isTransfer} disabled={savingIncomeCategories}
                      onChange={e => patch({ isTransfer: e.target.checked })} />
                    Transfer
                  </label>
                  <select value={c.activity ?? 'operating'} onChange={e => patch({ activity: e.target.value })} disabled={savingIncomeCategories}
                    title="Cash Flow Statement section this category feeds"
                    className="text-xs border border-gray-200 rounded px-1.5 py-0.5 bg-white text-gray-600">
                    <option value="operating">Operating</option>
                    <option value="investing">Investing</option>
                    <option value="financing">Financing</option>
                  </select>
                </div>
              </div>
            )
          })}
          {incomeCategories.length === 0 && <p className="text-sm text-gray-400">None configured.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="text" placeholder="e.g. Client receipts" value={newIncomeCategory}
            onChange={e => setNewIncomeCategory(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') addIncomeCategory() }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={addIncomeCategory} disabled={savingIncomeCategories}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Bank accounts</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">The accounts you pick from when uploading a bank statement. Declaring them here keeps the same account under one name, so re-uploading a longer statement for a month replaces the earlier one instead of double-counting. Deactivate to hide from the upload dropdown without touching committed statements.</p>
        <div className="space-y-1.5 mb-2">
          {bankAccounts.map((a, i) => (
            <div key={a.label || i} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className={`truncate ${a.active ? '' : 'text-gray-400 line-through'}`}>{a.label}</span>
              <button onClick={() => saveBankAccounts(bankAccounts.map((x, j) => j === i ? { ...x, active: !x.active } : x))}
                disabled={savingBankAccounts} className="ml-auto text-xs text-gray-500 hover:text-gray-800 disabled:opacity-40">
                {a.active ? 'Deactivate' : 'Activate'}
              </button>
              <button onClick={() => saveBankAccounts(bankAccounts.filter((_, j) => j !== i))}
                disabled={savingBankAccounts} className="text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {bankAccounts.length === 0 && <p className="text-sm text-gray-400">None configured.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="text" placeholder="e.g. Kotak current a/c" value={newBankAccount}
            onChange={e => setNewBankAccount(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') addBankAccount() }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={addBankAccount} disabled={savingBankAccounts}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Inbound GRN by email</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Forward a vendor challan (PDF) to a dedicated address and MFlow parses it and auto-files the GRN against the matching PO. Anything it can't confidently match is emailed to your PO-notification recipients for manual upload. The receiving domain + webhook must be set up in Resend for this to receive mail.</p>

        <label className="flex items-center gap-2 text-sm mb-3">
          <input type="checkbox" checked={inboundGrn.enabled}
            disabled={savingInbound || !EMAIL_RE.test(inboundGrn.address)}
            onChange={e => saveInboundGrn({ ...inboundGrn, enabled: e.target.checked })} />
          <span>Enabled{!EMAIL_RE.test(inboundGrn.address) && <span className="text-gray-400"> — set a receiving address first</span>}</span>
        </label>

        <label className="block text-xs text-gray-600 mb-1">Receiving address</label>
        <input type="email" placeholder="grn@in.millstory.in" value={inboundGrn.address}
          onChange={e => setInboundGrn({ ...inboundGrn, address: e.target.value })}
          onBlur={() => { const a = inboundGrn.address.trim().toLowerCase(); if (a === '' || EMAIL_RE.test(a)) saveInboundGrn({ ...inboundGrn, address: a }) }}
          className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm mb-3" />

        <label className="block text-xs text-gray-600 mb-1">Allowed senders <span className="text-gray-400">— full address or @domain; mail from anyone else is not auto-filed. Tick <b>Excel</b> for a sender whose GRN arrives as a spreadsheet instead of a PDF.</span></label>
        <div className="space-y-1.5 mb-2">
          {inboundGrn.allowedSenders.map((s, i) => (
            <div key={s || i} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="truncate">{s}</span>
              <label className="ml-auto flex items-center gap-1 text-xs text-gray-500 shrink-0" title="This sender emails GRNs as an Excel sheet (parsed by column), not a PDF.">
                <input type="checkbox" checked={inboundGrn.xlsxSenders.includes(s)} disabled={savingInbound}
                  onChange={e => saveInboundGrn({ ...inboundGrn, xlsxSenders: e.target.checked ? [...inboundGrn.xlsxSenders, s] : inboundGrn.xlsxSenders.filter(x => x !== s) })} />
                Excel
              </label>
              <button onClick={() => saveInboundGrn({ ...inboundGrn, allowedSenders: inboundGrn.allowedSenders.filter((_, j) => j !== i), xlsxSenders: inboundGrn.xlsxSenders.filter(x => x !== s) })}
                disabled={savingInbound} className="text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {inboundGrn.allowedSenders.length === 0 && <p className="text-sm text-gray-400">None — with an empty list, no email is auto-filed.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="text" placeholder="ap@acme.com or @acme.com" value={newInboundSender}
            onChange={e => setNewInboundSender(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') addInboundSender() }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={addInboundSender} disabled={savingInbound}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
        {inboundErr && <p className="text-xs text-red-600 mt-2">{inboundErr}</p>}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Inbound PO by email</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Forward a client PO (PDF) to a dedicated address and MFlow parses it into an editable draft. POs from the same client for the same delivery day are grouped into one run and held for the grouping window below, then jobs are created automatically — <b>only</b> once every SKU is confirmed and a delivery date is known. Anything it can't do automatically is emailed to your PO-notification recipients with how to unblock. Because you <b>forward</b> the PO, the allowed sender is your forwarding mailbox. The receiving domain + webhook must be set up in Resend.</p>

        <label className="flex items-center gap-2 text-sm mb-3">
          <input type="checkbox" checked={inboundPo.enabled}
            disabled={savingInboundPo || !EMAIL_RE.test(inboundPo.address)}
            onChange={e => saveInboundPo({ ...inboundPo, enabled: e.target.checked })} />
          <span>Enabled{!EMAIL_RE.test(inboundPo.address) && <span className="text-gray-400"> — set a receiving address first</span>}</span>
        </label>

        <label className="block text-xs text-gray-600 mb-1">Receiving address</label>
        <input type="email" placeholder="po@in.millstory.in" value={inboundPo.address}
          onChange={e => setInboundPo({ ...inboundPo, address: e.target.value })}
          onBlur={() => { const a = inboundPo.address.trim().toLowerCase(); if (a === '' || EMAIL_RE.test(a)) saveInboundPo({ ...inboundPo, address: a }) }}
          className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm mb-3" />

        <label className="block text-xs text-gray-600 mb-1">Grouping window (minutes) <span className="text-gray-400">— how long to wait for more POs from the same client/day before creating jobs (5–1440).</span></label>
        <input type="number" min={5} max={1440} placeholder="60" value={inboundPo.bufferMinutes}
          onChange={e => setInboundPo({ ...inboundPo, bufferMinutes: Number(e.target.value) })}
          onBlur={() => { const m = Math.round(Number(inboundPo.bufferMinutes)); if (Number.isInteger(m) && m >= 5 && m <= 1440) saveInboundPo({ ...inboundPo, bufferMinutes: m }) }}
          className="w-32 border border-gray-200 rounded-lg px-3 py-1.5 text-sm mb-3" />

        <label className="block text-xs text-gray-600 mb-1">Allowed senders <span className="text-gray-400">— full address or @domain; mail from anyone else is not ingested. This is the mailbox you forward from.</span></label>
        <div className="space-y-1.5 mb-2">
          {inboundPo.allowedSenders.map((s, i) => (
            <div key={s || i} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <span className="truncate">{s}</span>
              <button onClick={() => saveInboundPo({ ...inboundPo, allowedSenders: inboundPo.allowedSenders.filter((_, j) => j !== i) })}
                disabled={savingInboundPo} className="ml-auto text-gray-400 hover:text-red-600 disabled:opacity-40">✕</button>
            </div>
          ))}
          {inboundPo.allowedSenders.length === 0 && <p className="text-sm text-gray-400">None — with an empty list, no email is ingested.</p>}
        </div>
        <div className="flex gap-2 items-center">
          <input type="text" placeholder="ap@moksh.com or @moksh.com" value={newInboundPoSender}
            onChange={e => setNewInboundPoSender(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') addInboundPoSender() }}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={addInboundPoSender} disabled={savingInboundPo}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add</button>
        </div>
        {inboundPoErr && <p className="text-xs text-red-600 mt-2">{inboundPoErr}</p>}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Attendance &amp; geo-fence</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">
          Workers punch in and out from <strong>My Warehouse → Punch In/Out</strong>. Location never blocks a punch — it
          only classifies it, and anything outside the fence or without a location goes to Attendance Review.
          Set the centre to the <strong>mill entry gate</strong>, where people actually stand to punch.
        </p>

        <label className="flex items-center gap-2 text-sm mb-3">
          <input type="checkbox" checked={att.enabled}
            disabled={savingAtt || att.lat === null || att.lng === null}
            onChange={e => setAtt({ ...att, enabled: e.target.checked })} />
          <span>Enabled{(att.lat === null || att.lng === null) && <span className="text-gray-400"> — set the gate location first</span>}</span>
        </label>

        <div className="grid grid-cols-2 gap-2 mb-2">
          <div>
            <label className="block text-xs text-gray-600 mb-1">Gate latitude</label>
            <input type="number" step="any" placeholder="12.879658" value={att.lat ?? ''}
              onChange={e => setAtt({ ...att, lat: e.target.value === '' ? null : Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Gate longitude</label>
            <input type="number" step="any" placeholder="77.739229" value={att.lng ?? ''}
              onChange={e => setAtt({ ...att, lng: e.target.value === '' ? null : Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
        </div>
        {/* Standing at the gate and pressing this is the only way to set the centre that can't be
            got wrong — a Google Maps URL carries both a place pin and a camera centre, and they can
            sit hundreds of metres apart. */}
        <button
          onClick={async () => {
            const pos = await getPositionSafe()
            if (!pos) { setAttErr('Could not read your location — allow location access, or type the coordinates.'); return }
            setAttErr(null)
            setAtt(a => ({ ...a, lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) }))
          }}
          className="mb-3 bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm">
          Use my current location
        </button>

        <div className="grid grid-cols-2 gap-2 mb-2">
          <div>
            <label className="block text-xs text-gray-600 mb-1">Fence radius (m)</label>
            <input type="number" value={att.radiusM}
              onChange={e => setAtt({ ...att, radiusM: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Ignore fixes vaguer than (m)</label>
            <input type="number" value={att.minAccuracyM}
              onChange={e => setAtt({ ...att, minAccuracyM: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
        </div>
        <p className="text-xs text-gray-500 mb-3">
          Keep the radius generous — a metal-roofed mill gives 50–200 m of GPS error, so a tight fence turns honest
          punches into review items. A fix vaguer than the second number counts as “no location”, never as “away”.
        </p>

        <div className="grid grid-cols-2 gap-2 mb-2">
          <div>
            <label className="block text-xs text-gray-600 mb-1">Shift start</label>
            <input type="time" value={minToHHMM(att.shiftStartMinutes)}
              onChange={e => setAtt({ ...att, shiftStartMinutes: hhmmToMin(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Shift end</label>
            <input type="time" value={minToHHMM(att.shiftEndMinutes)}
              onChange={e => setAtt({ ...att, shiftEndMinutes: hhmmToMin(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Arrival grace (min)</label>
            <input type="number" value={att.arrivalGraceMinutes}
              onChange={e => setAtt({ ...att, arrivalGraceMinutes: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Overtime starts after (min)</label>
            <input type="number" value={att.otThresholdMinutes}
              onChange={e => setAtt({ ...att, otThresholdMinutes: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
        </div>

        <div className="border-t border-gray-100 pt-3 mb-3">
          <p className="text-xs font-medium text-gray-600 mb-1.5">Enforcement</p>
          <label className="flex items-start gap-2 text-sm mb-2">
            <input type="checkbox" className="mt-0.5" checked={att.enforceRadius}
              onChange={e => setAtt({ ...att, enforceRadius: e.target.checked })} />
            <span>
              Refuse punches outside the fence
              <span className="block text-xs text-gray-500">
                On: a worker confirmed beyond the radius cannot punch at all. Off: the punch is recorded and
                flagged for review instead. Turn this off if honest workers start getting locked out.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={att.requireLocation}
              onChange={e => setAtt({ ...att, requireLocation: e.target.checked })} />
            <span>
              Also refuse punches with no location
              <span className="block text-xs text-gray-500">
                Closes the “switch location off and punch from home” loophole — but a worker whose GPS
                genuinely fails indoors then cannot punch either, and needs a supervisor every time.
              </span>
            </span>
          </label>
        </div>

        <div className="grid grid-cols-2 gap-2 mb-1">
          <div>
            <label className="block text-xs text-gray-600 mb-1">Absence divisor (days/month)</label>
            <input type="number" value={att.absenceDivisor}
              onChange={e => setAtt({ ...att, absenceDivisor: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">Overtime rate multiplier</label>
            <input type="number" step="0.1" value={att.otMultiplier}
              onChange={e => setAtt({ ...att, otMultiplier: Number(e.target.value) })}
              className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
          </div>
        </div>
        <p className="text-xs text-gray-500 mb-3">These last two are the pay rules. Nothing uses them yet — payouts arrive in the next phase.</p>

        <div className="flex items-center gap-3">
          <button onClick={saveAttendance} disabled={savingAtt}
            className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">
            {savingAtt ? 'Saving…' : 'Save attendance settings'}
          </button>
          {attSaved && <span className="text-xs text-green-600">Saved.</span>}
          {attErr && <span className="text-xs text-red-600">{attErr}</span>}
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="font-semibold">Packs per carton · by pack size</p>
        <p className="text-xs text-gray-600 mt-1 mb-3">Drives the packer's carton reconciliation warning at Pack &amp; Carton.</p>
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

type Template = { _id: string; label: string; categoryKey: string; defaultAmount: number; dayOfMonth: number; defaultTiming: 'paid' | 'due'; active: boolean }

// Recurring-expense templates (rent/salaries/utilities). Plant-manager config; each emits a monthly
// editable "expected" draft on the Expenses page.
function RecurringTemplatesManager() {
  const [templates, setTemplates] = useState<Template[]>([])
  const [cats, setCats] = useState<{ key: string; label: string }[]>([])
  const [form, setForm] = useState({ label: '', categoryKey: '', defaultAmount: '', dayOfMonth: '1', defaultTiming: 'paid' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const load = async () => {
    try {
      setTemplates((await apiGet<{ templates: Template[] }>('/expenses/recurring-templates')).templates)
      setCats((await apiGet<{ categories: { key: string; label: string }[] }>('/expenses/categories')).categories)
    } catch { /* money-role only */ }
  }
  useEffect(() => { load() }, [])

  const add = async () => {
    setErr(null); setBusy(true)
    try {
      await apiPost('/expenses/recurring-templates', {
        label: form.label.trim(), categoryKey: form.categoryKey,
        defaultAmount: Number(form.defaultAmount), dayOfMonth: Number(form.dayOfMonth), defaultTiming: form.defaultTiming,
      })
      setForm({ label: '', categoryKey: '', defaultAmount: '', dayOfMonth: '1', defaultTiming: 'paid' })
      await load()
    } catch { setErr('Could not add — check the fields.') } finally { setBusy(false) }
  }
  const toggle = async (t: Template) => { await apiPatch(`/expenses/recurring-templates/${t._id}`, { ...t, active: !t.active }); await load() }
  const del = async (t: Template) => { await apiDelete(`/expenses/recurring-templates/${t._id}`); await load() }

  return (
    <div className="border-t border-gray-100 pt-4">
      <p className="text-xs font-medium text-gray-600">Recurring expenses</p>
      <p className="text-xs text-gray-500 mb-1.5">Rent, salaries, utilities. Each month a pre-filled, editable "expected" draft appears on the Expenses page — confirm the amount to record it.</p>
      <div className="space-y-1.5 mb-2">
        {templates.map(t => (
          <div key={t._id} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <span className={`truncate ${t.active ? '' : 'text-gray-400 line-through'}`}>{t.label}</span>
            <span className="text-xs text-gray-400 whitespace-nowrap">₹{t.defaultAmount.toLocaleString('en-IN')} · day {t.dayOfMonth} · {t.defaultTiming === 'due' ? 'bill' : 'paid'}</span>
            <button onClick={() => toggle(t)} className="ml-auto text-xs text-gray-500 hover:text-gray-800">{t.active ? 'Deactivate' : 'Activate'}</button>
            <button onClick={() => del(t)} className="text-gray-400 hover:text-red-600">✕</button>
          </div>
        ))}
        {templates.length === 0 && <p className="text-sm text-gray-400">None configured.</p>}
      </div>
      {err && <p className="text-xs text-red-600 mb-1">{err}</p>}
      <div className="grid grid-cols-2 gap-2">
        <input placeholder="Label e.g. Office rent" value={form.label} onChange={e => setForm(f => ({ ...f, label: e.target.value }))} className="col-span-2 border border-gray-200 rounded-lg px-3 py-1.5 text-sm" />
        <select value={form.categoryKey} onChange={e => setForm(f => ({ ...f, categoryKey: e.target.value }))} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
          <option value="">— category —</option>
          {cats.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        <input type="number" placeholder="Amount ₹" value={form.defaultAmount} onChange={e => setForm(f => ({ ...f, defaultAmount: e.target.value }))} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
        <select value={form.dayOfMonth} onChange={e => setForm(f => ({ ...f, dayOfMonth: e.target.value }))} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
          {Array.from({ length: 28 }, (_, i) => i + 1).map(d => <option key={d} value={d}>Day {d}</option>)}
        </select>
        <select value={form.defaultTiming} onChange={e => setForm(f => ({ ...f, defaultTiming: e.target.value }))} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
          <option value="paid">Already paid</option>
          <option value="due">Owed (bill)</option>
        </select>
      </div>
      <button onClick={add} disabled={busy || !form.label.trim() || !form.categoryKey || !form.defaultAmount}
        className="mt-2 bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">+ Add recurring</button>
    </div>
  )
}
