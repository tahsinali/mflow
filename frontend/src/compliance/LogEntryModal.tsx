import { useState } from 'react'
import { X, Loader2, Check } from 'lucide-react'
import { apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadCompliancePhoto } from './photoUpload'
import type { ComplianceType, Schedule } from './types'
import { TYPE_LABEL, ROLE_SHORT } from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white w-full'
const lbl = 'text-xs font-medium text-gray-500 block'

interface Props {
  type: ComplianceType
  schedule?: Schedule | null   // set when completing a scheduled item; null/undefined = ad-hoc
  reworkOf?: string | null     // set when redoing work that failed verification
  title?: string
  onClose: () => void
  onSaved: () => void
}

// One record form for every compliance entry — scheduled completion or ad-hoc. Renders the
// type-specific fields, captures photos to Firebase Storage, then posts the log. Mobile-first: large
// tap targets, the camera input opens the phone camera directly.
export default function LogEntryModal({ type, schedule, reworkOf, title, onClose, onSaved }: Props) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const isPM = (user?.roles ?? []).includes('plant_manager')

  const [notes, setNotes] = useState('')
  const [external, setExternal] = useState('')
  const [details, setDetails] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Per-item attestations defined on the schedule ("hands washed", "jewellery removed"). Ad-hoc
  // entries have no schedule and so no checklist.
  const checklist = schedule?.checklist ?? []
  const [ticked, setTicked] = useState<string[]>([])
  const toggle = (label: string) =>
    setTicked(t => (t.includes(label) ? t.filter(x => x !== label) : [...t, label]))
  const missed = checklist.filter(c => !ticked.includes(c)).length

  // Yes/no questions from the schedule. Unanswered stays unanswered — never defaulted to a No.
  const questions = schedule?.questions ?? []
  const [answers, setAnswers] = useState<Record<string, 'yes' | 'no'>>({})
  const unanswered = questions.filter(q => !answers[q]).length

  const setD = (k: string, v: string) => setDetails(d => ({ ...d, [k]: v }))

  const submit = async () => {
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      const d: Record<string, unknown> = {}
      if (type === 'maintenance') {
        if (details.kind) d.kind = details.kind
        if (details.partsReplaced) d.partsReplaced = details.partsReplaced
        if (details.downtimeMinutes) d.downtimeMinutes = Number(details.downtimeMinutes)
        if (isPM && details.cost) d.cost = Number(details.cost)
      } else if (type === 'hygiene') {
        if (details.cleaningAgent) d.cleaningAgent = details.cleaningAgent
        if (details.method) d.method = details.method
      } else if (type === 'pest') {
        if (details.stationsChecked) d.stationsChecked = details.stationsChecked
        if (details.activityFound) d.activityFound = details.activityFound
        if (details.actionTaken) d.actionTaken = details.actionTaken
        if (isPM && details.cost) d.cost = Number(details.cost)
      }
      await apiPost('/compliance/logs', {
        type, scheduleId: schedule?._id, notes, reworkOfLogId: reworkOf ?? undefined,
        externalPerformer: external, details: d, photos, checklist: ticked,
        answers: Object.entries(answers).map(([label, answer]) => ({ label, answer })),
      })
      onSaved()
    } catch (e) {
      setErr(apiErrorMessage(e)); setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg sm:rounded-2xl rounded-t-2xl max-h-[92vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 sticky top-0 bg-white">
          <div>
            <div className="font-semibold text-sm">{title ?? `Record — ${TYPE_LABEL[type]}`}</div>
            {schedule && <div className="text-xs text-gray-400">{schedule.title}{schedule.target ? ` · ${schedule.target}` : ''}</div>}
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-4 space-y-3">
          {/* reference-only "what to bring" from the schedule — shown, never recorded */}
          {schedule?.materials && schedule.materials.length > 0 && (
            <div className="text-xs text-gray-500 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2">
              <span className="font-medium text-gray-600">Bring:</span> {schedule.materials.map(m => m.item).join(', ')}
            </div>
          )}
          {/* checklist — the substance of the check, so it leads the form */}
          {checklist.length > 0 && (
            <div>
              <span className={lbl}>Checklist</span>
              <div className="mt-1 border border-gray-200 rounded-lg divide-y divide-gray-100">
                {checklist.map(c => {
                  const on = ticked.includes(c)
                  return (
                    <label key={c} className="flex items-center gap-3 px-3 py-2.5 cursor-pointer active:bg-gray-50">
                      <input type="checkbox" checked={on} onChange={() => toggle(c)} className="w-5 h-5 accent-emerald-600 shrink-0" />
                      <span className={`text-sm ${on ? 'text-gray-900' : 'text-gray-600'}`}>{c}</span>
                    </label>
                  )
                })}
              </div>
              {missed > 0 && (
                <div className="text-[11px] text-amber-600 mt-1">
                  {missed} not ticked — this is recorded as-is. Add a note explaining why.
                </div>
              )}
            </div>
          )}

          {/* yes/no questions */}
          {questions.length > 0 && (
            <div>
              <span className={lbl}>Questions</span>
              <div className="mt-1 border border-gray-200 rounded-lg divide-y divide-gray-100">
                {questions.map(q => (
                  <div key={q} className="px-3 py-2.5 flex items-center gap-3">
                    <span className="text-sm text-gray-700 flex-1 min-w-0">{q}</span>
                    <div className="flex gap-1 shrink-0">
                      {(['yes', 'no'] as const).map(v => (
                        <button key={v} type="button" onClick={() => setAnswers(a => ({ ...a, [q]: v }))}
                          className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${
                            answers[q] === v
                              ? v === 'yes' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-red-600 text-white border-red-600'
                              : 'bg-white border-gray-200 text-gray-600'}`}>
                          {v === 'yes' ? 'Yes' : 'No'}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              {unanswered > 0 && <div className="text-[11px] text-amber-600 mt-1">{unanswered} unanswered — recorded as blank.</div>}
            </div>
          )}

          {/* type-specific */}
          {type === 'maintenance' && <>
            <label className={lbl}>Work type
              <select className={`${inp} mt-0.5`} value={details.kind ?? ''} onChange={e => setD('kind', e.target.value)}>
                <option value="">—</option>
                <option value="preventive">Preventive service</option>
                <option value="breakdown">Breakdown</option>
                <option value="repair">Repair (vendor)</option>
                <option value="calibration">Calibration</option>
              </select>
            </label>
            <label className={lbl}>Parts replaced<input className={`${inp} mt-0.5`} value={details.partsReplaced ?? ''} onChange={e => setD('partsReplaced', e.target.value)} /></label>
            <div className="flex gap-2">
              <label className={`${lbl} flex-1`}>Downtime (min)<input type="number" min={0} className={`${inp} mt-0.5`} value={details.downtimeMinutes ?? ''} onChange={e => setD('downtimeMinutes', e.target.value)} /></label>
              {isPM && <label className={`${lbl} flex-1`}>Cost ₹<input type="number" min={0} className={`${inp} mt-0.5`} value={details.cost ?? ''} onChange={e => setD('cost', e.target.value)} /></label>}
            </div>
          </>}
          {type === 'hygiene' && <>
            <label className={lbl}>Cleaning agent<input className={`${inp} mt-0.5`} placeholder="e.g. food-grade sanitiser" value={details.cleaningAgent ?? ''} onChange={e => setD('cleaningAgent', e.target.value)} /></label>
            <label className={lbl}>Method<input className={`${inp} mt-0.5`} placeholder="e.g. mop / scrub / air-blow" value={details.method ?? ''} onChange={e => setD('method', e.target.value)} /></label>
          </>}
          {type === 'pest' && <>
            <label className={lbl}>Stations checked<input className={`${inp} mt-0.5`} placeholder="e.g. all 12 stations" value={details.stationsChecked ?? ''} onChange={e => setD('stationsChecked', e.target.value)} /></label>
            <label className={lbl}>Activity found<input className={`${inp} mt-0.5`} placeholder="e.g. no activity / droppings at dock" value={details.activityFound ?? ''} onChange={e => setD('activityFound', e.target.value)} /></label>
            <label className={lbl}>Action taken<input className={`${inp} mt-0.5`} value={details.actionTaken ?? ''} onChange={e => setD('actionTaken', e.target.value)} /></label>
            {isPM && <label className={lbl}>Cost ₹<input type="number" min={0} className={`${inp} mt-0.5`} value={details.cost ?? ''} onChange={e => setD('cost', e.target.value)} /></label>}
          </>}

          {(type === 'pest' || type === 'maintenance') &&
            <label className={lbl}>Done by (external vendor / technician)
              <input className={`${inp} mt-0.5`} placeholder="Leave blank if done in-house" value={external} onChange={e => setExternal(e.target.value)} />
            </label>}

          <label className={lbl}>Notes<textarea className={`${inp} mt-0.5`} rows={2} value={notes} onChange={e => setNotes(e.target.value)} /></label>

          {/* photos */}
          <div>
            <span className={lbl}>Photos (evidence)</span>
            <div className="mt-1">
              <LocalPhotoPicker files={files} onChange={setFiles} disabled={saving} allowFile={false} />
            </div>
          </div>

          {/* Losing the Pass button would otherwise read as a bug — name who picks it up.
              Need BOTH flags: requiresVerify stays true even when the ladder terminates
              (verifyRoleHint === ''), which is when the backend sets verifyState to
              'not_required' instead of 'awaiting' — no one will actually verify then, so
              showing this banner would falsely promise a check that never happens. */}
          {schedule?.requiresVerify && (schedule.verifyNamesHint?.length || schedule.verifyRoleHint) && (
            <div className="rounded-lg bg-indigo-50 text-indigo-700 px-3 py-2.5 text-[13px]">
              {schedule.verifyNamesHint?.length
                ? `${schedule.verifyNamesHint.join(' or ')} will check this and mark it pass or fail.`
                : `A ${ROLE_SHORT(schedule.verifyRoleHint)} will check this and mark it pass or fail.`}
              {' '}It comes back here if it needs redoing.
            </div>
          )}

          {err && <div className="text-sm text-red-600">{err}</div>}
        </div>

        <div className="px-4 py-3 border-t border-gray-100 sticky bottom-0 bg-white">
          <button onClick={submit} disabled={saving}
            className="w-full bg-emerald-600 text-white rounded-lg py-2.5 text-sm font-medium hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-2">
            {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</> : <><Check className="w-4 h-4" /> Record entry</>}
          </button>
        </div>
      </div>
    </div>
  )
}
