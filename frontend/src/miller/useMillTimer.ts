import { ref, set, update } from 'firebase/database'
import { db } from '../firebase'

// Per-mill RTDB timer nodes. These are now purely a "which mills are running" source
// (consumed by useAllMillTimers → MillStatusBar / MillCheckWatcher). The floor-level
// check cadence lives in useFloorMillTimer.ts; `dueAt` here is NO LONGER a check
// deadline — it is retained only for schema/back-compat and is not read for alerting.
export interface MillTimerData {
  millRunId: string
  jobId: string
  millNumber: number
  millerUid: string
  millerName: string
  startedAt: number
  dueAt: number
  checkCount: number
  status: 'active' | 'checked' | 'stopped'
  lastCheckAt: number | null
  lastTemperature: number | null
}

// Standalone RTDB writes for callers that aren't a single-timer hook (e.g. the host form).
// Marks a mill as running so the floor timer + status bar can see it.
export async function startMillTimerNode(orgId: string, data: {
  millRunId: string; jobId: string; millNumber: number; millerUid: string; millerName: string
}) {
  const now = Date.now()
  await set(ref(db, `timers/${orgId}/${data.millRunId}`), {
    ...data, startedAt: now, dueAt: now + 45 * 60 * 1000, checkCount: 0,
    status: 'active', lastCheckAt: null, lastTemperature: null,
  } satisfies MillTimerData)
}

export async function stopMillTimerNode(orgId: string, millRunId: string) {
  await update(ref(db, `timers/${orgId}/${millRunId}`), { status: 'stopped' })
}
