import { useEffect, useState } from 'react'
import { ref, set, onValue, off, update } from 'firebase/database'
import { db } from '../firebase'

export interface MillTimerData {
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

export function useMillTimer(orgId: string, taskId: string) {
  const [timer, setTimer] = useState<MillTimerData | null>(null)

  useEffect(() => {
    if (!taskId || !orgId) return
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    onValue(timerRef, (snap) => {
      setTimer(snap.val() as MillTimerData | null)
    })
    return () => off(timerRef)
  }, [orgId, taskId])

  const startTimer = async (data: {
    jobId: string
    millNumber: number
    millerUid: string
    millerName: string
  }) => {
    const now = Date.now()
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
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
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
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
    const timerRef = ref(db, `timers/${orgId}/${taskId}`)
    await update(timerRef, { status: 'stopped' })
  }

  return { timer, startTimer, resetTimer, stopTimer }
}
