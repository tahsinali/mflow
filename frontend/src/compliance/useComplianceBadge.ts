import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'

export interface ComplianceBadge {
  rework: number
  toVerify: number
  // Per-type rework, so each My Work queue badges only its own type.
  reworkMaintenance: number
  reworkHygiene: number
  reworkPest: number
}

// Nav badge counts. Polled on a slow interval — this is an ambient indicator, not a live feed, and
// a tight poll on every page would cost more than the signal is worth. Refreshes on window focus so
// coming back to the tab after doing the work clears it.
export function useComplianceBadge(): ComplianceBadge {
  const { user } = useAuth()
  const [badge, setBadge] = useState<ComplianceBadge>({
    rework: 0, toVerify: 0, reworkMaintenance: 0, reworkHygiene: 0, reworkPest: 0,
  })

  useEffect(() => {
    if (!user) return
    let alive = true
    const load = async () => {
      try {
        const b = await apiGet<ComplianceBadge>('/compliance/badge')
        if (alive) setBadge(b)
      } catch { /* an ambient badge must never surface an error to the user */ }
    }
    load()
    const timer = setInterval(load, 120_000)
    window.addEventListener('focus', load)
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', load) }
  }, [user])

  return badge
}
