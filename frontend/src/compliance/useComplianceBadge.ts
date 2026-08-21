import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'

// Drawer badge counts. Combines the compliance engine (recurring rework + verify) with the incident
// engine (triage / assigned / review) into the handful of keys the nav actually renders:
//   myUpkeep  — everything actionable on the "My Upkeep" page: my own rework + incidents assigned
//               to me, PLUS (for verifier roles) work awaiting my sign-off — one page, one badge,
//               since /compliance/verify no longer exists as a separate destination.
//   toTriage  — incidents reported and not yet triaged        → "Incidents" (managers)
export interface ComplianceBadge {
  myUpkeep: number
  toTriage: number
}

interface RawCompliance { rework: number; toVerify: number }
interface RawIncident { toTriage: number; assigned: number; toReview: number }

// Nav badge counts. Polled on a slow interval — an ambient indicator, not a live feed. Refreshes on
// window focus so returning to the tab after doing the work clears it.
export function useComplianceBadge(): ComplianceBadge {
  const { user } = useAuth()
  const [badge, setBadge] = useState<ComplianceBadge>({ myUpkeep: 0, toTriage: 0 })

  useEffect(() => {
    if (!user) return
    let alive = true
    const load = async () => {
      try {
        const [c, i] = await Promise.all([
          apiGet<RawCompliance>('/compliance/badge'),
          apiGet<RawIncident>('/incidents/badge'),
        ])
        if (alive) setBadge({
          myUpkeep: (c.rework || 0) + (i.assigned || 0) + (c.toVerify || 0) + (i.toReview || 0),
          toTriage: i.toTriage || 0,
        })
      } catch { /* an ambient badge must never surface an error to the user */ }
    }
    load()
    const timer = setInterval(load, 120_000)
    window.addEventListener('focus', load)
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', load) }
  }, [user])

  return badge
}
