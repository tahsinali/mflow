import { useEffect, useState } from 'react'
import { fetchJobTimeline, type JobTimeline } from './api'

// Relative age like "5h 12m" / "2d 3h" from an ISO timestamp.
const relAge = (iso?: string | null) => {
  if (!iso) return null
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60), m = mins % 60
  if (h < 24) return `${h}h ${m}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}
const fmtIst = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''

export default function JobDrill({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [tl, setTl] = useState<JobTimeline | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => { setErr(false); fetchJobTimeline(jobId).then(setTl).catch(() => { setTl(null); setErr(true) }) }, [jobId])
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={onClose}>
      <div className="bg-surface-solid rounded-lg max-w-2xl w-full max-h-[80vh] overflow-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-start mb-3">
          <div>
            <h3 className="font-semibold">{tl?.poNumber ?? 'Job'} — timeline</h3>
            {tl?.createdAt && (
              <p className="text-xs text-ink-soft mt-0.5">
                {tl.status === 'pending' ? 'Pending' : 'Open'} since {fmtIst(tl.createdAt)} · {relAge(tl.createdAt)} ago
                {tl.deliveryDeadline ? ` · due ${fmtIst(tl.deliveryDeadline)}` : ''}
              </p>
            )}
          </div>
          <button onClick={onClose} className="text-ink-faint">✕</button>
        </div>
        {err ? <div className="text-bad">Couldn't load timeline.</div> : !tl ? <div className="text-ink-soft">Loading…</div> : (
          <ol className="space-y-1">
            {tl.tasks.map((t, i) => {
              const overrun = t.status === 'in_progress' && t.startedAt && t.expectedMinutes &&
                (Date.now() - new Date(t.startedAt).getTime()) / 60000 > t.expectedMinutes * 1.5
              return (
                <li key={`${t.taskType}-${i}`} className={`flex justify-between text-sm px-2 py-1 rounded ${
                  t.status === 'done' ? 'text-ink-faint'
                  : overrun ? 'bg-bad-soft text-bad'
                  : t.status === 'in_progress' ? 'bg-accent-soft text-accent'
                  : t.status === 'ready' ? 'text-ink' : 'text-ink-faint'}`}>
                  <span>{t.taskType} {t.owner ? `· ${t.owner}` : ''}</span>
                  <span>{t.status}{t.expectedMinutes ? ` · exp ${t.expectedMinutes}m` : ''}{t.status === 'ready' && t.readyAt ? ` · waiting ${relAge(t.readyAt)}` : ''}{t.durationMinutes != null ? ` · took ${t.durationMinutes}m` : ''}</span>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}
