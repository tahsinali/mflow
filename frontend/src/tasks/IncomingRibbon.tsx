import { useState, useEffect } from 'react'
import { Zap, RotateCcw } from 'lucide-react'
import { TASK_DISPLAY } from './TaskCard'
import { varietyStyle } from './varietyStyle'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { getLots } from '../rawmaterials/api'
import type { Task } from './types'

// Repetitive checks that support a 1-click action straight from the ribbon (#10). For QC gates the
// one-tap records "Not tested" (non-committal, non-blocking) — an actual Pass/Fail goes through the
// full form (Open). Handoff/approve actions keep their own label. Grain inspection additionally needs
// a declared lot for raw-stock consumption — quick-complete only when exactly ONE open lot exists,
// else it falls back to opening the form (never a blind, lot-less completion — breaks consumption).
const QUICK_PASS: Record<string, string> = {
  qm_trial_psd_check: 'Proceed w/o test',
  qm_grain_inspection: 'Proceed w/o test',
  qm_incoming_goods_check: 'Proceed w/o test',         // repack/outsourced: same lot-declare + quick path as grain inspection
  // packer_print_sample_pouches has no ribbon quick-action — nothing is actually sent to the QM from
  // this card, so a "Send to QM" one-tap was misleading. The packer Opens it and taps Verified.
  qm_review_batch_code_photo: '✓ Approve',       // QM one-tap approve (fail → full form)
}

const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }) : ''

// These quick-actions auto-declare the grain lot, so the one-tap is only offered when exactly ONE
// open lot with stock exists (see the lot check below); otherwise the QM must Open the full card.
const GRAIN_TYPES = new Set(['qm_grain_inspection', 'qm_incoming_goods_check'])

// A freshly-dropped task shows as a thin ribbon in the reserved top slot — never as a full card —
// so it can't shove the worker's current cards around. "Open" turns it into a real (expanded) card.
export default function IncomingRibbon({ task, onOpen, onQuickDone }: { task: Task; onOpen: () => void; onQuickDone?: () => void }) {
  const { user } = useAuth()
  const job = task.jobId
  const vs = varietyStyle(job?.grainVariety)
  // Ribbon label = task name + the finished-goods identity (curated SKU short-label, else the product
  // name — NOT the clientSku code, which can be a packing-method BOM key like "…-STICKER"), so a worker
  // can tell which job a drop belongs to at a glance. Matches the finished-goods label the cards show.
  // Abbreviate the long names to keep it on one line: Intermediate Goods → IG, Quality Check → QC.
  const skuTag = job?.skuShortLabel || job?.product
  const taskName = (TASK_DISPLAY[task.taskType] ?? task.taskType)
    .replace(/Intermediate Goods/g, 'IG')
    .replace(/Quality Check/g, 'QC')
  const label = skuTag ? `${taskName} · ${skuTag}` : taskName
  const released = !!task.releasedAt
  // Icon-only badge — frees horizontal space for the urgent pill + ship date + Quick Pass, especially
  // on mobile. A crisp glowing/pulsing lightning bolt for a new drop (↩ for a released task); full
  // text on hover. No background blob — the bolt itself is the signal.
  const badgeTitle = released ? 'Task released back to pool' : 'New task dropped'
  const isUrgent = job?.priority === 'urgent'
  const isMakeup = !!job?.parentJobId // #15: a backorder/makeup child for a PO's unproduced remainder
  const dispatchBy = job?.deliveryDeadline
  const quickLabel = QUICK_PASS[task.taskType]
  const [busy, setBusy] = useState(false)

  // For grain / incoming checks the one-tap auto-declares the lot — only possible when exactly one
  // open lot with stock exists. Load it to decide whether to even offer the button.
  const isGrain = GRAIN_TYPES.has(task.taskType)
  const [autoLot, setAutoLot] = useState<{ lotId: string; rawMaterialId: string } | null>(null)
  useEffect(() => {
    if (!isGrain) return
    let alive = true
    const variety = job?.grainVariety
    // Scope by the product's actual RawMaterial (resolved server-side via ProductConfig) when known;
    // else the legacy varietyKey === grainVariety match. A product's grainVariety is NOT its material's
    // varietyKey for e.g. besan→chana-dal, so the varietyKey match alone would exclude the correct lot
    // and the one-tap Quick-Pass would silently never appear.
    const rawId = (job as any)?.resolvedRawMaterialId as string | undefined
    getLots('open')
      .then(r => {
        // Only auto-fill from a lot of THIS job's grain (never a sugar/leaven lot).
        const nonEmpty = (r.items ?? []).filter(l => l.status === 'open' && l.remaining > 0 &&
          (rawId ? String(l.rawMaterialId) === rawId : (!variety || l.varietyKey === variety)))
        if (alive) setAutoLot(nonEmpty.length === 1 ? { lotId: nonEmpty[0].lotId, rawMaterialId: String(nonEmpty[0].rawMaterialId) } : null)
      })
      .catch(() => { if (alive) setAutoLot(null) })
    return () => { alive = false }
  }, [isGrain, task._id])

  // Grain quick-action shows only when a single non-empty lot can be auto-filled; else force Open.
  const canQuickPass = !!quickLabel && (!isGrain || !!autoLot)

  // Default PASS payloads — marked quickPass so the audit trail distinguishes a one-tap pass from a
  // full-form pass (lets us spot rubber-stamping later).
  const quickPayload = async (): Promise<Record<string, unknown> | 'open'> => {
    if (task.taskType === 'qm_trial_psd_check') {
      return { result: 'not_tested', psdConfigured: false, notes: '', method: 'quick_pass', quickPass: true }
    }
    // Print-sample handoff ("ask QM to verify") + QM batch-code approval — no data/gating, just a
    // marked one-tap completion (quickPass:true keeps it distinguishable in the audit trail).
    if (task.taskType === 'packer_print_sample_pouches' || task.taskType === 'qm_review_batch_code_photo') {
      return { result: 'pass', method: 'quick_pass', quickPass: true }
    }
    // grain inspection + incoming goods check: declare the single non-empty open lot (resolved at
    // render into autoLot); if it's no longer the sole non-empty lot, send the operator to the full form.
    if (!autoLot) return 'open'
    return {
      moisture: null, odour: 'normal',
      visual: { colour: false, appearance: false, liveInsects: false, mould: false, webbing: false },
      result: 'not_tested', declaredLots: [{ lotId: autoLot.lotId, rawMaterialId: autoLot.rawMaterialId }],
      method: 'quick_pass', quickPass: true,
    }
  }

  const handleQuickPass = async () => {
    setBusy(true)
    try {
      const payload = await quickPayload()
      if (payload === 'open') { setBusy(false); onOpen(); return }
      if (task.status === 'ready') await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      await apiPost(`/tasks/${task._id}/complete`, { completionData: payload, userName: user?.displayName })
      onQuickDone?.()
    } catch {
      setBusy(false)
      onOpen() // anything unexpected → fall back to the full form rather than silently failing
    }
  }

  return (
    // The whole strip is tappable (opens the full card) — no separate Open button, which frees the
    // width for the label. The quick-action button stops propagation so it still fires on its own.
    <div role="button" tabIndex={0} onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
      className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 cursor-pointer active:bg-amber-100">
      <span title={badgeTitle} aria-label={badgeTitle} className="shrink-0 flex items-center">
        {released
          ? <RotateCcw className="w-4 h-4 text-gray-400" />
          : <Zap className="w-5 h-5 animate-pulse" strokeWidth={2} style={{ color: '#1e90ff', filter: 'drop-shadow(0 0 4px rgba(30,144,255,0.9))' }} />}
      </span>
      {isUrgent && <span className="text-[10px] font-bold uppercase tracking-wide bg-red-600 text-white rounded-full px-2 py-0.5 whitespace-nowrap">Urgent</span>}
      {isMakeup && <span title="Partial order makeup batch" className="text-[10px] font-bold uppercase tracking-wide bg-orange-500 text-white rounded-full px-2 py-0.5 whitespace-nowrap">Makeup</span>}
      <span className="flex-1 min-w-0 truncate text-xs text-gray-700">
        {job?.shortId && <><b className="font-mono" style={{ color: vs.idText }}>{job.shortId}</b>{' · '}</>}
        {dispatchBy && <><span className="text-gray-400">🚚 {fmtDate(dispatchBy)}</span>{' · '}</>}
        {label}
      </span>
      {canQuickPass && (
        <button onClick={e => { e.stopPropagation(); handleQuickPass() }} disabled={busy}
          className="text-xs font-semibold text-slate-700 border border-slate-300 bg-white rounded-md px-3 py-1 whitespace-nowrap active:bg-slate-100 disabled:opacity-50">
          {busy ? '…' : quickLabel}
        </button>
      )}
    </div>
  )
}
