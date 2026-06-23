import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { TASK_FORMS } from './taskForms'
import MillingProgressBar from '../miller/MillingProgressBar'
import PackerStockBar from '../stock/PackerStockBar'
import BatchCodeInfo from './forms/BatchCodeInfo'
import { varietyStyle } from './varietyStyle'
import type { Task } from './types'

// Batch-code action steps (post-release): the packer/QM need the released code + label details
// (packing date, expiry, MRP) to apply to the sample, photograph for approval, then mass-code.
const BATCH_CODE_STEPS = new Set([
  'packer_print_sample_pouches', 'packer_upload_sample_photo', 'qm_review_batch_code_photo',
])

// Role → team label for the "next step forwarded to …" confirmation on completion.
const ROLE_LABELS: Record<string, string> = {
  plant_manager: 'Plant Manager', ops_manager: 'Ops Manager', quality_manager: 'Quality',
  supervisor: 'Supervisor', inventory_manager: 'Inventory', miller: 'Miller',
  siever: 'Siever', packer: 'Packer', dispatcher: 'Dispatch',
}

// "Where did this go next?" confirmation. No unlocked step = end of line; a same-role next step
// stays with you; otherwise name the team(s) the next step was forwarded to.
function nextStepMessage(completedRole?: string, nextRoles?: string[]): string {
  const roles = [...new Set(nextRoles ?? [])]
  if (roles.length === 0) return 'Job complete ✓'
  const others = roles.filter(r => r !== completedRole)
  if (others.length === 0) return 'Next step ready for you'
  return `Forwarded to ${others.map(r => ROLE_LABELS[r] ?? r).join(' & ')}`
}

export const TASK_DISPLAY: Record<string, string> = {
  qm_grain_inspection: 'Grain Inspection',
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
  siever_confirm_mesh_fitted: 'Confirm Mesh Fitted',
  siever_clean_sieve_pre_run: 'Pre-Run Sieve Clean',
  siever_sieve_run: 'Sieve Run',
  siever_log_choker: 'Log Choker Output',
  qm_flour_moisture_test: 'Intermediate Goods Quality Check',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  qm_release_batch_code: 'Release Batch Code',
  packer_print_sample_pouches: 'Print Sample Pouches',
  packer_upload_sample_photo: 'Upload Pouch Photo',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Batchcode all labels/pouches',
  packer_fill_pouches: 'Fill Pouches/Jars',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',
  qm_qc_gate_2: 'QC Gate 2',
  packer_box_and_carton: 'Box & Carton',
  dispatcher_dispatch: 'Dispatch',
}

// Informational notes shown on a task card (for steps where the next action isn't obvious).
const TASK_NOTES: Record<string, string> = {
  miller_clean_mill_pre_run: 'Photo capture for cleaning will be added later.',
}

// Packing/dispatch tasks: shown with a unit-based meta line (not kg).
const PACK_TASK_TYPES = new Set([
  'qm_release_batch_code', 'packer_print_sample_pouches', 'packer_upload_sample_photo',
  'qm_review_batch_code_photo', 'packer_code_all_pouches', 'packer_fill_pouches',
  'packer_seal_pouches', 'qm_metal_detection', 'qm_qc_gate_2', 'packer_box_and_carton',
  'dispatcher_dispatch',
])

// `onComplete` runs after a task is completed (callers may animate the card away). `onStart` runs
// after a task is *started* — it must be a plain refetch, NOT the completion animation. When omitted
// it falls back to `onComplete` (fine for the non-merged queue, where onComplete is just a refetch).
export default function TaskCard({ task, onComplete, onStart, merged = false, mergedJobIds }: { task: Task; onComplete: () => void; onStart?: () => void; merged?: boolean; mergedJobIds?: string[] }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'done' | 'removing'>('idle')
  const [nextMsg, setNextMsg] = useState<string | null>(null)

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType

  const job = task.jobId
  const vs = varietyStyle(job?.grainVariety)
  const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
  // Packing/dispatch tasks are unit-based (pouches/jars), not kg — show "N units of <product> · <size> g".
  const isPackTask = PACK_TASK_TYPES.has(task.taskType)
  const jobMeta = !job ? '' : (isPackTask && job.targetUnits != null
    ? [
        `${job.targetUnits} units of ${product}`,
        job.packSizeGrams != null ? `${job.packSizeGrams} g` : '',
        job.clientName || '',
      ].filter(Boolean).join(' · ')
    : [
        job.qty != null ? `${job.qty} ${job.unit ?? 'kg'}` : '',
        job.expiryDate ? `exp ${fmtDate(job.expiryDate)}` : '',
        job.clientName || '',
      ].filter(Boolean).join(' · '))

  const handleStart = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      ;(onStart ?? onComplete)()
    } catch (err) {
      console.error('Failed to start task', err)
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
    setLoading(true)
    try {
      const completePath = merged ? `/tasks/${task._id}/merged-complete` : `/tasks/${task._id}/complete`
      const res = await apiPost<{ ok: boolean; completedRole?: string; nextRoles?: string[] }>(completePath, {
        completionData, userName: user?.displayName,
        ...(merged ? { snapshotJobIds: mergedJobIds } : {}),
      })
      if (merged) { onComplete(); return }
      // Box & Carton is the terminal production step (WS-2 #10): dispatch is now the Challan action,
      // so prompt the floor to get a challan from the supervisor instead of showing a generic done.
      const isTerminal = task.taskType === 'packer_box_and_carton'
      setNextMsg(isTerminal
        ? 'Job completed — ask your supervisor for the Challan to dispatch'
        : nextStepMessage(res?.completedRole, res?.nextRoles))
      setPhase('done')
      // The terminal "get a challan" prompt dwells longer so the floor can actually read it.
      const dwell = isTerminal ? 3000 : 1300
      setTimeout(() => setPhase('removing'), dwell)
      setTimeout(() => onComplete(), dwell + 480)
    } catch (err) {
      console.error('Failed to complete task', err)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="border-l-4 rounded-lg p-4 shadow-sm" style={{
      borderLeftColor: vs.bar,
      overflow: 'hidden',
      transition: 'max-height .45s ease, opacity .35s ease, margin .45s ease, padding .45s ease, background-color .3s ease',
      maxHeight: phase === 'removing' ? 0 : 1000,
      opacity: phase === 'removing' ? 0 : 1,
      backgroundColor: phase === 'idle' ? '#fff' : '#ecfdf5',
    }}>
      {phase !== 'idle' && (
        <div className="mb-1">
          <p className="text-sm font-extrabold text-emerald-700">Done ✓</p>
          {nextMsg && <p className="text-sm font-semibold text-emerald-800 mt-0.5">{nextMsg}</p>}
        </div>
      )}
      <div className="flex items-start justify-between cursor-pointer" onClick={() => setExpanded(!expanded)}>
        <div>
          <div className="flex items-center gap-2 mb-0.5">
            {job?.shortId && (
              <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{job.shortId}</span>
            )}
            <span className="text-xs text-gray-400">{job?.skuShortLabel || product}{job?.clientName ? ` ${job.clientName}` : ''}{job?.poNumber ? ` · ${job.poNumber}` : ''}</span>
          </div>
          {jobMeta && <p className="text-[11px] text-gray-400 mb-0.5">{jobMeta}</p>}
          <p className="font-semibold text-gray-900">{displayName}</p>
          {job?.rushClamped && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-600 text-white">RUSH</span>
          )}
          {(job?.productionMode === 'outsourced' || (!job?.productionMode && job?.outsourced)) && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-purple-100 text-purple-700">OUTSOURCED</span>
          )}
          {job?.productionMode === 'repack' && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700">REPACK</span>
          )}
          <span className={`inline-block mt-1 text-xs px-2 py-0.5 rounded-full ${
            task.status === 'in_progress' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
          }`}>
            {task.status === 'in_progress' ? 'In Progress' : 'Ready'}
          </span>
        </div>
        <span className="text-gray-300 text-lg ml-2">{expanded ? '▲' : '▼'}</span>
      </div>

      {task.taskType === 'miller_milling' && task.jobId && (
        <MillingProgressBar jobId={task.jobId._id} targetQty={task.jobId.qty} />
      )}

      {task.taskType === 'packer_fill_pouches' && job?.grainVariety && (
        <PackerStockBar grainVariety={job.grainVariety} />
      )}

      {expanded && (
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
          {task.status === 'in_progress' && (() => {
            const FormComp = TASK_FORMS[task.taskType]
            if (FormComp) {
              return <FormComp task={task} loading={loading} onSubmit={(data) => handleTapDone(data)} />
            }
            return (
              <button onClick={() => handleTapDone()} disabled={loading}
                className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
                {loading ? 'Saving…' : 'Mark Done'}
              </button>
            )
          })()}
        </div>
      )}
    </div>
  )
}
