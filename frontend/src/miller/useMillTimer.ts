import { useEffect, useState } from 'react'
import { ref, set, onValue, off, update } from 'firebase/database'
import { db } from '../firebase'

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

export function useMillTimer(orgId: string, millRunId: string) {
  const [timer, setTimer] = useState<MillTimerData | null>(null)

  useEffect(() => {
    if (!millRunId || !orgId) return
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    onValue(timerRef, (snap) => setTimer(snap.val() as MillTimerData | null))
    return () => off(timerRef)
  }, [orgId, millRunId])

  const startTimer = async (data: {
    millRunId: string
    jobId: string
    millNumber: number
    millerUid: string
    millerName: string
  }) => {
    const now = Date.now()
    const timerRef = ref(db, `timers/${orgId}/${data.millRunId}`)
    await set(timerRef, {
      ...data,
      startedAt: now,
      dueAt: now + 45 * 60 * 1000,
      checkCount: 0,
      status: 'active',
      lastCheckAt: null,
      lastTemperature: null,
    } satisfies MillTimerData)
  }

  const resetTimer = async (temperature: number) => {
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    const now = Date.now()
    await update(timerRef, {
      dueAt: now + 45 * 60 * 1000,
      checkCount: (timer?.checkCount ?? 0) + 1,
      status: 'active',
      lastCheckAt: now,
      lastTemperature: temperature,
    })
  }

  const stopTimer = async () => {
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    await update(timerRef, { status: 'stopped' })
  }

  return { timer, startTimer, resetTimer, stopTimer }
}

// Standalone RTDB writes for callers that aren't a single-timer hook (e.g. the host form).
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
