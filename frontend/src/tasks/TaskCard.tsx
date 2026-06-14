import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { useMillTimer } from '../miller/useMillTimer'
import MillCountdown from '../miller/MillCountdown'
import MillCheckAlert from '../miller/MillCheckAlert'
import { TASK_FORMS } from './taskForms'
import type { Task } from './types'

export const TASK_DISPLAY: Record<string, string> = {
  qm_grain_inspection: 'Grain Inspection',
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
  qm_flour_moisture_test: 'Flour Moisture Test',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  packer_print_sample_pouches: 'Print Sample Pouches',
  packer_upload_sample_photo: 'Upload Pouch Photo',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Code All Pouches',
  packer_fill_pouches: 'Fill Pouches',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',
  qm_qc_gate_2: 'QC Gate 2',
  packer_box_and_carton: 'Box & Carton',
  dispatcher_dispatch: 'Dispatch',
}

// Informational notes shown on a task card (for steps where the next action isn't obvious).
const TASK_NOTES: Record<string, string> = {
  miller_trial_run: 'After this, the Quality Manager checks the particle size (Trial PSD) — full milling begins once it’s approved.',
  miller_clean_mill_pre_run: 'Photo capture for cleaning will be added later.',
}

export default function TaskCard({ task, onComplete }: { task: Task; onComplete: () => void }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [millNumber, setMillNumber] = useState(1)
  const [timerExpired, setTimerExpired] = useState(false)
  const isMillingRun = task.taskType === 'miller_full_milling_run'
  const { timer, startTimer, resetTimer, stopTimer } = useMillTimer(
    user?.orgId ?? '',
    isMillingRun ? task._id : ''
  )

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType

  const job = task.jobId
  const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
  const jobMeta = job ? [
    job.qty != null ? `${job.qty} ${job.unit ?? 'kg'}` : '',
    job.expiryDate ? `exp ${fmtDate(job.expiryDate)}` : '',
    job.clientName || '',
  ].filter(Boolean).join(' · ') : ''

  const handleStart = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      if (isMillingRun && user) {
        await startTimer({
          jobId: task.jobId?._id ?? '',
          millNumber,
          millerUid: user.uid,
          millerName: user.displayName,
        })
      }
      onComplete()
    } catch (err) {
      console.error('Failed to start task', err)
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
    setLoading(true)
    try {
      if (isMillingRun) await stopTimer()
      await apiPost(`/tasks/${task._id}/complete`, {
        completionData,
        userName: user?.displayName,
      })
      onComplete()
    } catch (err) {
      console.error('Failed to complete task', err)
    } finally {
      setLoading(false)
    }
  }

  const statusColor = task.status === 'in_progress'
    ? 'border-l-orange-400 bg-orange-50'
    : 'border-l-blue-400 bg-white'

  return (
    <>
      {isMillingRun && timerExpired && task.status === 'in_progress' && timer && (
        <MillCheckAlert
          millNumber={timer.millNumber}
          checkCount={timer.checkCount}
          onSubmit={async (temperature) => {
            await resetTimer(temperature)
            setTimerExpired(false)
          }}
        />
      )}
      <div className={`border-l-4 ${statusColor} rounded-lg p-4 shadow-sm`}>
      <div className="flex items-start justify-between cursor-pointer" onClick={() => setExpanded(!expanded)}>
        <div>
          <p className="text-xs text-gray-400 mb-0.5">{product}</p>
          {jobMeta && <p className="text-[11px] text-gray-400 mb-0.5">{jobMeta}</p>}
          <p className="font-semibold text-gray-900">{displayName}</p>
          <span className={`inline-block mt-1 text-xs px-2 py-0.5 rounded-full ${
            task.status === 'in_progress' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
          }`}>
            {task.status === 'in_progress' ? 'In Progress' : 'Ready'}
          </span>
        </div>
        <span className="text-gray-300 text-lg ml-2">{expanded ? '▲' : '▼'}</span>
      </div>

      {expanded && (
        <div className="mt-4 space-y-2">
          {TASK_NOTES[task.taskType] && (
            <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">{TASK_NOTES[task.taskType]}</p>
          )}
          {task.status === 'ready' && (
            <div className="space-y-3">
              {isMillingRun && (
                <div>
                  <label className="text-xs font-medium text-gray-600 block mb-1">Mill Number</label>
                  <select
                    value={millNumber}
                    onChange={e => setMillNumber(Number(e.target.value))}
                    className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  >
                    {[1, 2, 3, 4, 5].map(n => (
                      <option key={n} value={n}>Mill {n}</option>
                    ))}
                  </select>
                </div>
              )}
              <button
                onClick={handleStart}
                disabled={loading}
                className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
              >
                {loading ? 'Starting…' : isMillingRun ? 'Start Milling Run' : 'Start Task'}
              </button>
            </div>
          )}
          {task.status === 'in_progress' && (() => {
            const FormComp = TASK_FORMS[task.taskType]
            if (FormComp) {
              return <FormComp task={task} loading={loading} onSubmit={(data) => handleTapDone(data)} />
            }
            if (isMillingRun) {
              return (
                <div className="space-y-3">
                  {timer && timer.status === 'active' && (
                    <MillCountdown
                      dueAt={timer.dueAt}
                      onExpired={() => setTimerExpired(true)}
                    />
                  )}
                  {!timer && (
                    <p className="text-xs text-gray-400 text-center">Starting timer…</p>
                  )}
                  <button
                    onClick={() => handleTapDone({ method: 'milling_complete', checkCount: timer?.checkCount ?? 0 })}
                    disabled={loading}
                    className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
                  >
                    {loading ? 'Saving…' : 'Milling Complete'}
                  </button>
                </div>
              )
            }
            return (
              <button
                onClick={() => handleTapDone()}
                disabled={loading}
                className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
              >
                {loading ? 'Saving…' : 'Mark Done'}
              </button>
            )
          })()}
        </div>
      )}
      </div>
    </>
  )
}
