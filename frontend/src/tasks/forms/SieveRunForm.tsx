import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiPatch, apiDelete, apiErrorMessage } from '../../api/client'
import ChecklistField from '../fields/ChecklistField'
import ChoiceSelect from '../fields/ChoiceSelect'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorStr, priorEnum, priorNum } from './prior'

// One-card sieve run: Sieve Setup (mesh grade + integrity + pre-run clean) is folded in on top, then
// the sieved sub-lots, choker, and post-run clean. All facts still recorded individually in
// completionData for the HACCP record.
const PRE_CLEAN_ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']
const POST_CLEAN_ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']

interface SubLot {
  _id: string
  index: number
  kg?: number          // sievers enter kg directly now
  drumCount?: number   // legacy lots
  quality: 'normal' | 'coarse' | 'fine'
  notes: string
  status: string
}

const QUALITIES: Array<'normal' | 'coarse' | 'fine'> = ['normal', 'coarse', 'fine']

export default function SieveRunForm({ task, onSubmit, loading, targetOverride }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [kgPerDrum, setKgPerDrum] = useState(0)   // legacy fallback for old drum-count lots
  const [lots, setLots] = useState<SubLot[]>([])
  const [editing, setEditing] = useState<string | null>(null) // sub-lot _id, or 'new', or null
  const [kg, setKg] = useState<number | ''>('')   // kg in the sub-lot being added/edited
  // kg a sub-lot represents: entered kg, else legacy drums × kg/drum.
  const lotKg = (l: SubLot) => l.kg ?? ((l.drumCount ?? 0) * kgPerDrum)
  const [quality, setQuality] = useState<'normal' | 'coarse' | 'fine'>('normal')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')  // surfaces save/delete failures instead of swallowing them
  // Once-per-card entries rehydrate from the task's draft completionData (saved via /draft below) so a
  // page reload mid-run doesn't wipe them — same field `prior` reads for reopened tasks.
  const prior = priorBag(task)
  // Folded-in Sieve Setup fields (mesh grade + integrity + pre-run clean).
  const [meshGrade, setMeshGrade] = useState(priorStr(prior, 'meshGrade', '40'))
  const [integrity, setIntegrity] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'integrity', ['pass', 'fail', 'not_tested'] as const) ?? 'pass')
  const [preClean, setPreClean] = useState<Record<string, boolean>>(((prior.preRunClean as any)?.checks) ?? {})
  // Choker (byproduct) output — logged on the run card (W1). Non-blocking: empty is treated as 0.
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg', ''))
  // Post-run sieve clean, folded in.
  const [postClean, setPostClean] = useState<Record<string, boolean>>(((prior.postRunClean as any)?.checks) ?? {})
  const [skipClean, setSkipClean] = useState<boolean>(!!(prior.postRunClean as any)?.skipped)
  // Live milling pool for this variety (grain milled vs sieved) — the ceiling on how much can be sieved.
  // Milling & sieving overlap, so this ticks up as the miller loads; polled every 15s.
  const [milledKg, setMilledKg] = useState(0)

  const loadLots = () => { if (jobId) apiGet<SubLot[]>(`/sublots?jobId=${jobId}`).then(setLots).catch(() => {}) }
  useEffect(() => {
    if (productKey) apiGet<{ kgPerDrum?: number }>(`/product-config/${productKey}`)
      .then(c => { setKgPerDrum(c.kgPerDrum ?? 0) }).catch(() => {})
    loadLots()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productKey, jobId])

  // Poll the live grain-milled ceiling for this variety's current batch.
  useEffect(() => {
    if (!productKey) return
    let on = true
    const fetch = () => apiGet<{ milledKg: number }>(`/mill-runs/pool?variety=${encodeURIComponent(productKey)}`)
      .then(p => { if (on) setMilledKg(Number(p.milledKg) || 0) }).catch(() => {})
    fetch()
    const id = setInterval(fetch, 15000)
    return () => { on = false; clearInterval(id) }
  }, [productKey])

  // Persist the once-per-card fields as a draft so a reload doesn't reset them. Debounced; fire-and-
  // forget (a lost draft just means re-entering). Completion still overwrites completionData in full.
  useEffect(() => {
    const id = setTimeout(() => {
      apiPatch(`/tasks/${task._id}/draft`, {
        completionData: {
          meshGrade, integrity,
          preRunClean: { checks: preClean },
          postRunClean: skipClean ? { skipped: true } : { checks: postClean },
          chokerKg: chokerKg === '' ? undefined : Number(chokerKg),
        },
      }).catch(() => {})
    }, 500)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meshGrade, integrity, preClean, postClean, skipClean, chokerKg])

  const startAdd = () => { setEditing('new'); setKg(''); setQuality('normal'); setNotes(''); setErr('') }
  const startEdit = (l: SubLot) => { setEditing(l._id); setKg(Math.round(lotKg(l)) || ''); setQuality(l.quality); setNotes(l.notes); setErr('') }
  const valid = kg !== '' && Number(kg) > 0

  const sievedKg = lots.reduce((s, l) => s + lotKg(l), 0)
  // Ceiling: sieved can't exceed grain milled (only enforced once we have a milling figure; fail-open
  // at 0 so a missing/lagging pool never blocks the siever). For an edit, discount the row's old kg.
  const editingOldKg = editing && editing !== 'new' ? lotKg(lots.find(l => l._id === editing) ?? ({} as SubLot)) : 0
  const availableKg = milledKg > 0 ? Math.max(0, milledKg - (sievedKg - editingOldKg)) : Infinity
  // Compare at whole-kg resolution (the resolution we display), and only block when STRICTLY above —
  // entering exactly the milled amount is allowed. Avoids "only 2627 milled, reduce" when you typed 2627.
  const wouldExceed = valid && Math.round(Number(kg)) > Math.round(availableKg)

  const save = async () => {
    if (!valid || wouldExceed) return
    setBusy(true); setErr('')
    try {
      const body = { kg: Number(kg), quality, notes: notes.trim() }
      if (editing === 'new') await apiPost('/sublots', { jobId, ...body })
      else await apiPatch(`/sublots/${editing}`, body)
      setEditing(null); loadLots()
    } catch (e) { setErr(apiErrorMessage(e)) } finally { setBusy(false) }
  }

  const del = async (id: string) => {
    if (!window.confirm('Delete this sub-lot?')) return
    setBusy(true); setErr('')
    try { await apiDelete(`/sublots/${id}`); loadLots() } catch (e) { setErr(apiErrorMessage(e)) } finally { setBusy(false) }
  }

  // Sieved-vs-order target (the job's finished-flour goal). Consolidated run → pooled target.
  const targetKg = targetOverride ?? task.jobId?.qty
  const target = typeof targetKg === 'number' ? targetKg : null
  const overTarget = target !== null && sievedKg > target
  const barPct = target && target > 0 ? Math.min(100, (sievedKg / target) * 100) : 0

  const preCleanReady = PRE_CLEAN_ITEMS.every(i => preClean[i])
  const postCleanReady = skipClean || POST_CLEAN_ITEMS.every(i => postClean[i])
  const canComplete = preCleanReady && postCleanReady && editing === null

  const handleComplete = () => {
    if (!canComplete) return
    if (target && target > 0 && kgPerDrum > 0) {
      const diffPct = Math.abs(sievedKg - target) / target * 100
      if (diffPct > 5 && !window.confirm(
        `Sieved flour ≈ ${sievedKg.toFixed(0)} kg but the job target is ${target.toFixed(0)} kg (${diffPct.toFixed(0)}% off). ` +
        `Please double-check the sub-lots before completing.\n\nComplete anyway?`)) return
    }
    onSubmit({
      // folded-in setup
      meshGrade, integrity, preRunClean: { checks: preClean },
      // sieve run
      subLotCount: lots.length, sievedKg, chokerKg: chokerKg === '' ? 0 : Number(chokerKg), flourKg: sievedKg,
      postRunClean: skipClean
        ? { skipped: true, reason: 'Same variety continuing — no clean needed' }
        : { checks: postClean },
      method: 'sieve_run_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      {/* ── Sieve Setup (folded in) ── */}
      <div className="border border-gray-200 rounded-lg p-3 space-y-3">
        <p className="text-xs font-semibold text-gray-500">Ready the sieve</p>
        <ChoiceSelect label="Required mesh grade" value={meshGrade} options={['23', '28', '40', '120']} onChange={setMeshGrade} />
        <div>
          <p className="text-xs text-gray-600 mb-1">Mesh integrity — inspect for tears</p>
          <PassFailToggle value={integrity} onChange={setIntegrity} passLabel="✓ Intact" failLabel="✕ Torn" />
        </div>
        <div>
          <p className="text-xs text-gray-600 mb-1">Pre-run clean</p>
          <ChecklistField items={PRE_CLEAN_ITEMS} checked={preClean} onChange={setPreClean} />
        </div>
      </div>

      {/* ── Live milled ceiling ── */}
      {milledKg > 0 && (
        <div className="bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 text-xs text-amber-900">
          <div className="flex justify-between">
            <span>Milled so far <b>{Math.round(milledKg)} kg</b></span>
            <span><b>{Math.round(Math.max(0, milledKg - sievedKg))} kg</b> left to sieve</span>
          </div>
          <p className="text-[11px] text-amber-700 mt-0.5">Can’t sieve more than has been milled — updates live as the miller loads.</p>
        </div>
      )}

      {/* ── Sieved vs order target ── */}
      {target && kgPerDrum > 0 ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Sieved <b className="text-gray-900">{sievedKg.toFixed(0)} kg</b> of {target.toFixed(0)} kg target</span>
            <span className={overTarget ? 'text-amber-700 font-medium' : 'text-gray-500'}>
              {overTarget ? `over by ${(sievedKg - target).toFixed(0)} kg` : `${(target - sievedKg).toFixed(0)} kg to target`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${overTarget ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
        </div>
      ) : (
        <p className="text-xs text-gray-400">Set kg/drum in Product Config to see kg vs target.</p>
      )}

      <p className="text-xs font-medium text-gray-500">
        Sub-lots ({lots.length} · {sievedKg.toFixed(0)} kg)
      </p>

      {err && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{err}</p>}

      {lots.map(l => (
        <div key={l._id} className="flex items-center justify-between border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <span>#{l.index} · {lotKg(l).toFixed(0)} kg · <span className={l.quality === 'normal' ? 'text-gray-700' : 'text-amber-700'}>{l.quality}</span>{l.notes ? ` · ${l.notes}` : ''}</span>
          {editing === null && (
            <span className="flex gap-3">
              <button type="button" onClick={() => startEdit(l)} className="text-xs text-blue-600">edit</button>
              <button type="button" onClick={() => del(l._id)} className="text-xs text-red-600">delete</button>
            </span>
          )}
        </div>
      ))}

      {editing === null && (
        <button type="button" onClick={startAdd}
          className="w-full border-2 border-dashed border-blue-300 text-blue-700 rounded-lg py-2.5 text-sm font-medium hover:bg-blue-50">
          + Add sub-lot
        </button>
      )}

      {editing !== null && (
        <div className="border border-blue-200 bg-blue-50/40 rounded-lg p-3 space-y-2">
          <label className="block text-xs text-gray-600">Kgs in this sub-lot
            <input type="number" step="0.1" min="0" value={kg}
              onChange={e => setKg(e.target.value === '' ? '' : Number(e.target.value))}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          {wouldExceed && (
            <p className="text-[11px] text-red-600">Only {Math.round(availableKg)} kg has been milled and is left to sieve — reduce the amount.</p>
          )}
          <div>
            <p className="text-xs text-gray-600 mb-1">Flour quality</p>
            <div className="grid grid-cols-3 gap-2">
              {QUALITIES.map(q => (
                <button type="button" key={q} onClick={() => setQuality(q)}
                  className={`rounded-lg py-2 text-sm border capitalize ${quality === q ? (q === 'normal' ? 'bg-green-600 text-white border-green-600' : 'bg-amber-600 text-white border-amber-600') : 'border-gray-200'}`}>{q}</button>
              ))}
            </div>
          </div>
          {quality !== 'normal' && (
            <label className="block text-xs text-gray-600">Notes (optional)
              <input value={notes} onChange={e => setNotes(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={save} disabled={busy || !valid || wouldExceed} className="bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">{busy ? 'Saving…' : 'Save sub-lot'}</button>
            <button onClick={() => setEditing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
          </div>
        </div>
      )}

      {editing === null && (
        <div className="border border-gray-200 rounded-lg p-3 space-y-1">
          <label className="block text-xs text-gray-600">Choker / byproduct collected (kg) — optional
            <input type="number" step="0.1" min="0" value={chokerKg}
              onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
              placeholder="0 if none" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <p className="text-[11px] text-gray-400">Log the choker collected — loss/yield reconciliation is reviewed later by the ops manager.</p>
        </div>
      )}

      {editing === null && (
        <div className="border border-gray-200 rounded-lg p-3 space-y-2">
          <p className="text-xs font-medium text-gray-500">Post-run sieve clean</p>
          {skipClean
            ? <p className="text-[11px] text-gray-500">Skipped — same variety sieves next; the next Sieve Run pre-clean re-verifies.</p>
            : <ChecklistField items={POST_CLEAN_ITEMS} checked={postClean} onChange={setPostClean} />}
          <label className="flex items-center gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={skipClean} onChange={e => setSkipClean(e.target.checked)} />
            No clean needed (same variety sieves next)
          </label>
        </div>
      )}

      <button onClick={handleComplete}
        disabled={loading || !canComplete}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Sieve Run'}
      </button>
      {editing === null && !preCleanReady && <p className="text-[11px] text-amber-600">Complete the pre-run clean to finish.</p>}
      {editing === null && preCleanReady && !postCleanReady && <p className="text-[11px] text-amber-600">Confirm the post-run clean (or tick “no clean needed”) to complete.</p>}
    </div>
  )
}
