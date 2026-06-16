import { useEffect, useState } from 'react'
import { ref, onValue } from 'firebase/database'
import { db } from '../firebase'
import type { MillTimerData } from './useMillTimer'

export type ActiveMillTimer = MillTimerData

export function useAllMillTimers(orgId: string) {
  const [timers, setTimers] = useState<ActiveMillTimer[]>([])

  useEffect(() => {
    if (!orgId) return
    const timersRef = ref(db, `timers/${orgId}`)
    // Use the unsubscribe returned by onValue so cleanup removes ONLY this listener.
    // (off(ref) would detach every listener at this path — clobbering other consumers
    // like MillCheckWatcher and leaving this hook stuck on stale state.)
    const unsub = onValue(timersRef, (snap) => {
      const data = snap.val() as Record<string, MillTimerData> | null
      if (!data) { setTimers([]); return }
      const active = Object.entries(data)
        .filter(([, t]) => t.status === 'active')
        .map(([millRunId, t]) => ({ ...t, millRunId }))
      setTimers(active)
    })
    return () => unsub()
  }, [orgId])

  return timers
}
