import { useEffect, useState } from 'react'
import { fetchJobTimeline, type JobTimeline } from './api'

export default function JobDrill({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [tl, setTl] = useState<JobTimeline | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => { setErr(false); fetchJobTimeline(jobId).then(setTl).catch(() => { setTl(null); setErr(true) }) }, [jobId])
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={onClose}>
      <div className="bg-white rounded-lg max-w-2xl w-full max-h-[80vh] overflow-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-3">
          <h3 className="font-semibold">{tl?.poNumber ?? 'Job'} — timeline</h3>
          <button onClick={onClose} className="text-gray-400">✕</button>
        </div>
        {err ? <div className="text-red-500">Couldn't load timeline.</div> : !tl ? <div className="text-gray-500">Loading…</div> : (
          <ol className="space-y-1">
            {tl.tasks.map((t, i) => {
              const overrun = t.status === 'in_progress' && t.startedAt && t.expectedMinutes &&
                (Date.now() - new Date(t.startedAt).getTime()) / 60000 > t.expectedMinutes * 1.5
              return (
                <li key={`${t.taskType}-${i}`} className={`flex justify-between text-sm px-2 py-1 rounded ${
                  t.status === 'done' ? 'text-gray-400'
                  : overrun ? 'bg-red-50 text-red-700'
                  : t.status === 'in_progress' ? 'bg-blue-50 text-blue-700'
                  : t.status === 'ready' ? 'text-gray-800' : 'text-gray-400'}`}>
                  <span>{t.taskType} {t.owner ? `· ${t.owner}` : ''}</span>
                  <span>{t.status}{t.expectedMinutes ? ` · exp ${t.expectedMinutes}m` : ''}{t.durationMinutes != null ? ` · took ${t.durationMinutes}m` : ''}</span>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}
