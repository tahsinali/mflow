import { useEffect, useRef, useState } from 'react'
import { Target } from 'lucide-react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { TASK_FORMS } from './taskForms'
import MillingProgressBar from '../miller/MillingProgressBar'
import PackerStockBar from '../stock/PackerStockBar'
import BatchCodeInfo from './forms/BatchCodeInfo'
import HelpButton from './HelpButton'
import { fmtWeight } from '../lib/format'
import { varietyStyle } from './varietyStyle'
import type { Task, TaskAvailability } from './types'
import { InspectionPhotoGallery } from '../photos/InspectionPhotos'

// Batch-code action steps (post-release): the packer/QM need the released code + label details
// (packing date, expiry, MRP) to apply to the sample, photograph for approval, then mass-code.
const BATCH_CODE_STEPS = new Set([
  'packer_print_sample_pouches', 'qm_review_batch_code_photo',
])

export const TASK_DISPLAY: Record<string, string> = {
  qm_grain_inspection: 'Grain Lot Assignment',
  inventory_receive_goods: 'Receive Goods',
  qm_incoming_goods_check: 'Incoming Goods Inspection',
  miller_milling: 'Milling',
  miller_mill_setup: 'Mill Setup',
  miller_clean_mill_pre_run: 'Pre-Run Mill Clean',
  miller_trial_run: 'Trial Run (2kg)',
  qm_trial_psd_check: 'Trial PSD Check',
  miller_log_hopper_input: 'Log Hopper Input',
  miller_full_milling_run: 'Full Milling Run',
  miller_clean_mill_post_run: 'Post-Run Mill Clean',
  siever_sieve_setup: 'Sieve Setup',
  siever_sieve_run: 'Sieve Run',
  siever_log_choker: 'Log Choker Output',
  qm_flour_moisture_test: 'Intermediate Goods Quality Check',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  qm_release_batch_code: 'Release Batch Code',
  packer_print_sample_pouches: 'Ask QM to verify Batch Code',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Batch Coding',
  packer_apply_labels: 'Apply Stickers',
  packer_fill_pouches: 'Fill Pouches/Jars',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',  // legacy: only on in-flight jobs created before the QC-Gate merge
  qm_qc_gate_2: 'QC Gate',  // #8: renamed from "QC Gate 2"; now also covers metal detection (#7)
  packer_box_and_carton: 'Pack & Carton',
  dispatcher_dispatch: 'Dispatch',
}

// Informational notes shown on a task card (for steps where the next action isn't obvious).
const TASK_NOTES: Record<string, string> = {
  miller_clean_mill_pre_run: 'Photo capture for cleaning will be added later.',
}

// Packing/dispatch tasks: shown with a unit-based meta line (not kg).
const PACK_TASK_TYPES = new Set([
  'qm_release_batch_code', 'packer_print_sample_pouches',
  'qm_review_batch_code_photo', 'packer_code_all_pouches', 'packer_apply_labels', 'packer_fill_pouches',
  'packer_seal_pouches', 'qm_metal_detection', 'qm_qc_gate_2', 'packer_box_and_carton',
  'dispatcher_dispatch',
])

// Skill-gated task types → friendly skill name, for the "you need X skill" start error. Cards for
// unheld skills are now hidden from the queue, so this only shows on a stale/direct start attempt.
const SKILL_GATE_LABEL: Record<string, string> = {
  packer_print_sample_pouches: 'Batch coding',
  packer_code_all_pouches: 'Batch coding',
  packer_apply_labels: 'Stickering',
  packer_fill_pouches: 'Pouch filling',
  packer_seal_pouches: 'Sealing',
  packer_box_and_carton: 'Cartoning',
}

// The quantity actually recorded when a step was completed — shown on completed cards so a worker sees
// HOW MUCH they did, not just the target. Units for packing steps, kg for milling/sieving; pull-based
// steps (QC, inspection) carry no quantity → null (nothing shown).
function doneSummary(task: Task): string | null {
  const cd = (task.completionData || {}) as Record<string, unknown>
  const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : null }
  const units = (x: number) => `${x.toLocaleString()} units`
  switch (task.taskType) {
    case 'packer_code_all_pouches': { const t = n(cd.total); return t ? `${units(t)} coded` : null }
    case 'packer_apply_labels': { const t = n(cd.total); return t ? `${units(t)} labelled` : null }
    case 'packer_fill_pouches': { const t = n(cd.total); return t ? `${units(t)} filled` : null }
    case 'packer_seal_pouches': { const t = n(cd.total); return t ? `${units(t)} sealed` : null }
    case 'packer_box_and_carton': {
      const f = n(cd.filledUnits) ?? n(task.jobId?.packedUnits)
      const c = n(cd.cartonCount) ?? n(task.jobId?.cartonCount)
      const parts: string[] = []
      if (f) parts.push(`${units(f)} packed`)
      if (c) parts.push(`${c} carton${c === 1 ? '' : 's'}`)
      return parts.length ? parts.join(' · ') : null
    }
    case 'miller_milling': { const k = n(cd.milledTotalKg) ?? n(task.jobId?.milledTotalKg); return k ? `${Math.round(k)} kg milled` : null }
    case 'siever_sieve_run': { const k = n(cd.sievedKg) ?? n(cd.flourKg); return k ? `${Math.round(k)} kg sieved` : null }
    default: return null
  }
}

// `onComplete` runs after a task is completed (callers may animate the card away). `onStart` runs
// after a task is *started* — it must be a plain refetch, NOT the completion animation. When omitted
// it falls back to `onComplete` (fine for the non-merged queue, where onComplete is just a refetch).
export default function TaskCard({ task, onComplete, onStart, onRelease, merged = false, mergedJobIds, targetOverride, reopenable = false, onReopen, onCompletingChange, initialExpanded = false, avail }: { task: Task; onComplete: (jobId?: string) => void; onStart?: (jobId?: string) => void; onRelease?: () => void; merged?: boolean; mergedJobIds?: string[]; targetOverride?: number; reopenable?: boolean; onReopen?: () => void; onCompletingChange?: (delta: number) => void; initialExpanded?: boolean; avail?: TaskAvailability }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [startErr, setStartErr] = useState<string | null>(null)
  const [completeErr, setCompleteErr] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(initialExpanded)
  // Entrance fade+slide — only for a just-opened ribbon card, so it eases in instead of snapping.
  const [entered, setEntered] = useState(!initialExpanded)
  useEffect(() => {
    if (entered) return
    const id = requestAnimationFrame(() => setEntered(true))
    return () => cancelAnimationFrame(id)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const [phase, setPhase] = useState<'idle' | 'done' | 'removing'>('idle')
  // Collapse animation: the open card is uncapped (overflow visible, no max-height) so tall forms —
  // PSD tables, checklists, the FIFO lot picker — never clip their submit button. We only impose a
  // max-height while *removing*: pin to the measured pixel height, then drop to 0 on the next frame so
  // the height transition actually animates (you can't transition from height:auto/none).
  const cardRef = useRef<HTMLDivElement>(null)
  const [removalMaxH, setRemovalMaxH] = useState<number | 'none'>('none')
  useEffect(() => {
    if (phase !== 'removing') return
    const el = cardRef.current
    if (!el) { setRemovalMaxH(0); return }
    setRemovalMaxH(el.scrollHeight)
    const id = requestAnimationFrame(() => setRemovalMaxH(0))
    return () => cancelAnimationFrame(id)
  }, [phase])

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType
  // QC Gate is the last step in the workflow (it runs after Pack marks the job complete), so its
  // completion is where we prompt the floor to get the Challan from the supervisor to dispatch.
  const showChallanHandoff = task.taskType === 'qm_qc_gate_2'
  // Distinct POs on this job (consolidated jobs carry several), shown on the card's second line.
  const poText = (() => {
    const allocs = (task.jobId as any)?.sourceAllocations as { poNumber?: string }[] | undefined
    const nums = [...new Set((allocs ?? []).map(a => a?.poNumber).filter(Boolean) as string[])]
    return nums.length ? nums.join(' + ') : (task.jobId?.poNumber ?? '')
  })()

  const job = task.jobId
  const vs = varietyStyle(job?.grainVariety)

  // WS-6 status colour system. Two independent signals on separate channels so they don't collide:
  // variety stays on the left border; STATE is the pill; LATENESS is a subtle full-card background
  // tint (completed overrides — a done task is blue regardless of former lateness).
  // Lateness is measured against the job's DISPATCH date (the "Ship by" date shown below), the same
  // date every role sees — NOT the per-stage backward-scheduled task.dueDate (that differs by stage,
  // so the same job looked "late" to the miller a day before the QM). dueDate is only a legacy fallback.
  const dueIso = job?.deliveryDeadline ?? task.dueDate ?? job?.expiryDate
  const overdueMs = dueIso ? Date.now() - Date.parse(dueIso) : -Infinity
  const lateness: 'none' | 'late' | 'very_late' =
    overdueMs >= 864e5 ? 'very_late' : overdueMs > 0 ? 'late' : 'none'
  const overdueDays = overdueMs > 0 ? Math.floor(overdueMs / 864e5) : 0
  // Completed/completing cards stay blue (terminal) even if the task was overdue — but the OVERDUE
  // pill below still shows, so the lateness history isn't lost.
  const bgColor = reopenable || phase !== 'idle' ? '#dbeafe'   // blue-100: completed / completing (#3: darker, easier to spot)
    : lateness === 'very_late' ? '#fef2f2'                     // red-50: very late
    : lateness === 'late' ? '#fffbeb'                          // amber-50: late
    : '#fff'                                                   // white: not started / on-time
  const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''
  const fmtDateTime = (d?: string) => d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
  // Packing/dispatch tasks are unit-based (pouches/jars), not kg — show "N units of <product> · <size> g".
  const isPackTask = PACK_TASK_TYPES.has(task.taskType)
  // Client name intentionally omitted — the SKU short label (e.g. "NOICE Sharbati") already carries
  // the trade name (NOICE = Moksh), so showing clientName too just duplicates it.
  // The target quantity is the card's key actionable number, so it gets its own prominent pill (below).
  // Pack tasks target units, other tasks target the job qty (kg). On an in-progress unit-based task the
  // pill doubles as live progress — "<done> / <target> units" — using the tallied-so-far count that the
  // availability probe already reports (remaining = target − done). The product name is already in the
  // subtitle, so only the pack size rides along as context.
  const isUnitTarget = isPackTask && job?.targetUnits != null
  // Consolidated run: the card represents the whole variety run, not the lead SKU. Show the pooled
  // "to mill/sieve now" total (targetOverride) — the same number the parent run headline shows — and
  // drop the single-SKU short code below. Rounded to 1 decimal (summed job qtys accrue float noise).
  const mergedKgTarget = merged && typeof targetOverride === 'number' ? Math.round(targetOverride * 10) / 10 : null
  const targetNum = isUnitTarget ? job!.targetUnits! : (mergedKgTarget ?? job?.qty ?? null)
  const targetUnit = isUnitTarget ? 'units' : (job?.unit ?? 'kg')
  const doneUnits = task.status === 'in_progress' && isUnitTarget && avail
    ? Math.max(0, job!.targetUnits! - avail.remaining)
    : null
  const targetLabel = targetNum == null ? ''
    : doneUnits != null
      ? `${doneUnits.toLocaleString()} / ${targetNum.toLocaleString()} ${targetUnit}`
      : `${targetNum.toLocaleString()} ${targetUnit}`
  const targetContext = isPackTask && job?.packSizeGrams ? fmtWeight(job.packSizeGrams) : ''
  // QC gates: the QM wants the ACTUAL amount produced (her inspection scope), not just the target.
  // QC Gate (qm_qc_gate_2) runs after Box & Carton, so packedUnits/cartonCount are populated; QC Gate 1
  // runs after milling, so milledTotalKg is the produced amount. Null (e.g. QC-before-carton variant) → hide.
  const producedLabel: string | null = (() => {
    if (task.taskType === 'qm_qc_gate_2') {
      const u = job?.packedUnits
      if (u == null) return null
      const c = job?.cartonCount
      return `${u.toLocaleString()} units produced${c ? ` · ${c.toLocaleString()} carton${c === 1 ? '' : 's'}` : ''}`
    }
    if (task.taskType === 'qm_qc_gate_1') {
      const k = job?.milledTotalKg
      return k != null ? `${Math.round(k).toLocaleString()} kg produced` : null
    }
    return null
  })()
  // #1/#12: the PO dispatch-by date is the single unifying goal on every card. job.deliveryDeadline
  // IS the dispatch target (jobs schedule backward from it). Expiry is no longer shown on worker cards.
  const dispatchBy = job?.deliveryDeadline

  const handleStart = async () => {
    setLoading(true)
    setStartErr(null)
    try {
      // Merged runs claim the whole run (lead + near-horizon siblings) so peers/other shifts stop
      // seeing it; the snapshot scopes the claim to exactly the jobs shown on this card.
      if (merged) await apiPost(`/tasks/${task._id}/merged-start`, { snapshotJobIds: mergedJobIds })
      else await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      ;(onStart ?? onComplete)(task.jobId?._id)
    } catch (err) {
      console.error('Failed to start task', err)
      let code = ''
      try { code = JSON.parse((err as Error).message)?.error ?? '' } catch { /* non-JSON */ }
      const gateSkill = SKILL_GATE_LABEL[task.taskType]
      setStartErr(
        code === 'skill_required' && gateSkill
          ? `You need the "${gateSkill}" skill to do this — ask a manager to assign it.`
          : "Couldn't start this task — check your connection or permissions.",
      )
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
    setLoading(true)
    setCompleteErr(null)
    try {
      const completePath = merged ? `/tasks/${task._id}/merged-complete` : `/tasks/${task._id}/complete`
      await apiPost<{ ok: boolean }>(completePath, {
        completionData, userName: user?.displayName,
        ...(merged ? { snapshotJobIds: mergedJobIds } : {}),
      })
      if (merged) { onComplete(); return }
      // WS-6 21c: the completed card dwells in place (the queue doesn't reorder until the refetch),
      // showing "Task Completed — moved to the end", then collapses and reappears in the tap-to-reopen
      // block. Completion is the ONLY time a card moves. Terminal step dwells longer for the challan prompt.
      setPhase('done')
      onCompletingChange?.(1)  // pause the parent's 30s poll so it can't yank the card mid-dwell
      const dwell = 1000   // completed card holds "Task Completed" briefly, then collapses (1s, matching the 1s entrance fade; was 1.2s/3.2s)
      setTimeout(() => setPhase('removing'), dwell)
      setTimeout(() => { onCompletingChange?.(-1); onComplete(task.jobId?._id) }, dwell + 480)
    } catch (err) {
      console.error('Failed to complete task', err)
      let code = ''
      try { code = JSON.parse((err as Error).message)?.error ?? '' } catch { /* non-JSON */ }
      setCompleteErr(
        code === 'task_blocked_insufficient_material'
          ? 'Blocked — not enough material on hand to pack any units. A supervisor has been alerted; this clears automatically once stock is added.'
          : code === 'task_blocked_zero_output'
          ? 'Nothing recorded at this station yet — log the work done (units or kg) before completing. If the job is stalled here, leave it open or ask a supervisor to hold it.'
          : code === 'machine_skill_required'
          ? 'You need the machine-fill skill to complete a machine fill — ask a manager, or uncheck Machine.'
          : "Couldn't complete this task — check your connection.",
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <div style={{
      transition: 'opacity 1s ease, transform 1s ease',
      opacity: entered ? 1 : 0,
      transform: entered ? 'none' : 'translateY(-8px)',
    }}>
    <div ref={cardRef} className="border-l-4 rounded-lg p-4 shadow-sm" style={{
      borderLeftColor: vs.bar,
      // Visible (uncapped) when open so content never clips; hidden only during the collapse animation.
      overflow: phase === 'removing' ? 'hidden' : 'visible',
      transition: 'max-height .34s ease, opacity .26s ease, margin .34s ease, padding .34s ease, background-color .23s ease',
      maxHeight: phase === 'removing' ? removalMaxH : 'none',
      opacity: phase === 'removing' ? 0 : 1,
      backgroundColor: bgColor,
    }}>
      {phase !== 'idle' && (
        <div className="mb-1">
          <p className="text-sm font-extrabold text-blue-700">Hurray! Task Complete. 🎉</p>
          {showChallanHandoff && <p className="text-sm font-semibold text-blue-800 mt-1">Ask your supervisor for the Challan to dispatch</p>}
        </div>
      )}
      <div className={`flex items-start justify-between ${reopenable ? '' : 'cursor-pointer'}`}
        onClick={() => { if (!reopenable) setExpanded(!expanded) }}>
        <div>
          {/* Line 1: short code + task name. Line 2: SKU + PO(s). Then the target pill. */}
          <div className="flex items-center gap-2 mb-0.5 flex-wrap">
            {/* Single-SKU short code is meaningless on a consolidated run (the parent card lists every
                order's code in its expandable section) — suppress it in merged mode. */}
            {!merged && job?.shortId && (
              <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{job.shortId}</span>
            )}
            <span className="font-semibold text-gray-900">{displayName}</span>
          </div>
          <p className="text-xs text-gray-400 mb-1">{job?.skuShortLabel || product}{poText ? ` · ${poText}` : ''}</p>
          {dispatchBy && (
            <p className="text-[11px] font-semibold text-gray-600 mb-0.5">🚚 Ship by {fmtDate(dispatchBy)}</p>
          )}
          {targetLabel && (
            <span className="inline-flex items-center gap-1.5 mb-1 rounded-md bg-gray-100 border border-gray-200 px-2 py-0.5">
              <Target className="w-3.5 h-3.5 text-gray-500 shrink-0" strokeWidth={2.5} />
              <span className="text-base font-bold text-gray-900 leading-tight">{targetLabel}</span>
              {targetContext && <span className="text-xs font-normal text-gray-500">· {targetContext}</span>}
            </span>
          )}
          {/* QC gate: produced amount = the QM's inspection scope. */}
          {producedLabel && (
            <span className="inline-flex items-center gap-1.5 mb-1 ml-1 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5">
              <span className="text-sm font-bold text-emerald-800 leading-tight">📦 {producedLabel}</span>
            </span>
          )}
          {job?.rushClamped && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-600 text-white">RUSH</span>
          )}
          {(job?.productionMode === 'outsourced' || (!job?.productionMode && job?.outsourced)) && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-purple-100 text-purple-700">OUTSOURCED</span>
          )}
          {job?.productionMode === 'repack' && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700">REPACK</span>
          )}
          {/* #15: a makeup/backorder child produced for a PO's unfulfilled remainder. */}
          {job?.parentJobId && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-orange-100 text-orange-700">PARTIAL ORDER MAKEUP</span>
          )}
          {/* OVERDUE persists on completed cards too — the lateness history shouldn't vanish. */}
          {lateness !== 'none' && (
            <span className={`inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full ${
              lateness === 'very_late' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
            }`}>
              {overdueDays >= 1 ? `OVERDUE ${overdueDays}d` : 'OVERDUE'}
            </span>
          )}
          {reopenable ? (
            <>
              <span className="inline-flex items-center gap-2 mt-1 flex-wrap">
                <span className="text-xs px-2 py-0.5 rounded-full bg-blue-200 text-blue-800">Completed</span>
                {task.completionData?.result === 'not_tested' && (
                  <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 font-medium">Completed w/o test</span>
                )}
                {(() => {
                  // Always show a Reopen affordance on a completed card (orientation), but grey it out
                  // when the task can't be reopened — a later step already started, or it's terminal.
                  const canReopen = task.canReopen !== false && !!onReopen
                  return (
                    <button onClick={canReopen ? onReopen : undefined} disabled={!canReopen}
                      title={canReopen ? undefined : 'Can’t reopen — a later step has already started'}
                      className={`text-xs font-medium ${canReopen ? 'text-blue-600' : 'text-gray-300 cursor-not-allowed'}`}>
                      Reopen
                    </button>
                  )
                })()}
              </span>
              {(() => { const d = doneSummary(task); return d ? (
                <p className="text-sm mt-0.5"><span className="text-gray-500">Done</span> <b className="text-gray-900">{d}</b></p>
              ) : null })()}
              {task.completedAt && (
                <p className="text-[11px] text-gray-500 mt-0.5">Completed {fmtDateTime(task.completedAt)}</p>
              )}
              {/* Evidence photos recorded on this inspection, read-only. */}
              {(() => {
                const raw = (task.completionData as any)?.inspectionPhotos
                if (!Array.isArray(raw) || !raw.length) return null
                const list = raw
                  .map((p: any) => ({ url: String((typeof p === 'object' && p !== null ? p.url : p) ?? ''), tag: String(p?.tag ?? 'other') }))
                  .filter((p: { url: string }) => p.url)
                return list.length ? <div className="mt-1.5"><InspectionPhotoGallery photos={list} disabled /></div> : null
              })()}
              {/* Challan handoff shows on the last step (QC Gate), not the Pack card. */}
              {showChallanHandoff && (
                <p className="text-[11px] font-medium text-blue-800 mt-1">→ Hand to supervisor for the Challan</p>
              )}
            </>
          ) : (
            <span className="inline-flex items-center gap-2 mt-1 flex-wrap">
              <span className={`inline-block text-xs px-2 py-0.5 rounded-full ${
                task.status === 'in_progress' ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600'
              }`}>
                {task.status === 'in_progress' ? 'In Progress' : 'To do'}
              </span>
              {/* One-tap release: hands the claimed task back to the Available pool for peers. Partial
                  work (pack tallies etc.) survives — it's keyed by job, not the claimer. */}
              {task.status === 'in_progress' && onRelease && (
                <button onClick={e => { e.stopPropagation(); onRelease() }}
                  className="text-xs font-medium text-gray-500 hover:text-red-600 underline decoration-dotted">
                  Release
                </button>
              )}
            </span>
          )}
        </div>
        {!reopenable && <span className="text-gray-300 text-lg ml-2">{expanded ? '▲' : '▼'}</span>}
      </div>

      {!reopenable && task.taskType === 'miller_milling' && task.jobId && (
        <MillingProgressBar jobId={task.jobId._id} targetQty={mergedKgTarget ?? task.jobId.qty} variety={task.jobId.grainVariety} />
      )}

      {!reopenable && task.taskType === 'packer_fill_pouches' && job?.grainVariety && (
        <PackerStockBar grainVariety={job.grainVariety} />
      )}

      {/* A flour-drawing step with zero capacity (`blocked`) is HARD-blocked server-side — completing
          it 409s — so we say so, not "you can proceed". A partial shortage (some capacity, `blocked`
          false) is advisory: the backend allows the over-draw and alarms it (negative_stock sweep). */}
      {!reopenable && avail?.blocked ? (
        <div className="text-xs bg-red-50 text-red-700 rounded px-2 py-1 mt-2 mb-1">
          ⛔ Blocked — no {avail.shortages?.[0]?.name ?? 'flour'} on hand to pack any units. Add stock to continue; a supervisor has been alerted.
        </div>
      ) : !reopenable && avail?.shortages?.length ? (
        <div className="text-xs bg-amber-50 text-amber-800 rounded px-2 py-1 mt-2 mb-1">
          ⚠ Short: {avail.shortages.map(s => `${s.name} (−${Math.round(s.deficit)})`).join(', ')} — you can proceed; stock will go negative and be flagged.
        </div>
      ) : null}

      {!reopenable && expanded && (
        <div className="mt-4 space-y-2">
          {TASK_NOTES[task.taskType] && (
            <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">{TASK_NOTES[task.taskType]}</p>
          )}
          {BATCH_CODE_STEPS.has(task.taskType) && <BatchCodeInfo job={job} />}
          {task.status === 'ready' && (
            <button onClick={handleStart} disabled={loading}
              className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
              {loading ? 'Starting…' : 'Start Task'}
            </button>
          )}
          {startErr && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mt-2">{startErr}</p>}
          {completeErr && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mt-2">{completeErr}</p>}
          {task.status === 'in_progress' && (() => {
            const FormComp = TASK_FORMS[task.taskType]
            if (FormComp) {
              return <FormComp task={task} loading={loading} targetOverride={targetOverride} onSubmit={(data) => handleTapDone(data)} />
            }
            return (
              <button onClick={() => handleTapDone()} disabled={loading}
                className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
                {loading ? 'Saving…' : 'Mark Done'}
              </button>
            )
          })()}
          <HelpButton jobId={job?._id} context={`${job?.shortId ? job.shortId + ' · ' : ''}${displayName}`} />
        </div>
      )}
    </div>
    </div>
  )
}
