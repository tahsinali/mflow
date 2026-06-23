import { TASK_DISPLAY } from './TaskCard'
import { varietyStyle } from './varietyStyle'
import type { Task } from './types'

// A freshly-dropped task shows as a thin ribbon in the reserved top slot — never as a full card —
// so it can't shove the worker's current cards around. "Open" turns it into a real (expanded) card.
export default function IncomingRibbon({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const job = task.jobId
  const vs = varietyStyle(job?.grainVariety)
  const label = TASK_DISPLAY[task.taskType] ?? task.taskType
  // A released task (someone started then handed it back) reads differently from a brand-new one.
  const released = !!task.releasedAt
  const badge = released ? '↩ Task released back to pool' : '⚡ New task dropped!'
  return (
    <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5">
      <span className="text-[10px] font-bold uppercase tracking-wide bg-amber-500 text-white rounded-full px-2 py-0.5 whitespace-nowrap">{badge}</span>
      <span className="flex-1 min-w-0 truncate text-xs text-gray-700">
        {job?.shortId && <b className="font-mono" style={{ color: vs.idText }}>{job.shortId}</b>}{job?.shortId ? ' · ' : ''}{label}
      </span>
      <button onClick={onOpen}
        className="text-xs font-semibold text-amber-800 border border-amber-300 bg-white rounded-md px-3 py-1 whitespace-nowrap active:bg-amber-100">
        Open
      </button>
    </div>
  )
}
