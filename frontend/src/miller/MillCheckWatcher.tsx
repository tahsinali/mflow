import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { useAllMillTimers } from './useAllMillTimers'
import { useFloorMillTimer } from './useFloorMillTimer'
import { apiGet, apiPost } from '../api/client'
import MillCheckAlert, { type CheckPayload } from './MillCheckAlert'

export default function MillCheckWatcher() {
  const { user } = useAuth()
  const orgId = user?.roles.includes('miller') ? (user?.orgId ?? '') : ''

  // Active per-mill timer nodes are the floor's "which mills are running" source —
  // the same source MillStatusBar uses. startMillTimerNode/stopMillTimerNode keep
  // these in sync with running/cooling state.
  const timers = useAllMillTimers(orgId)
  const runningMills = Array.from(
    new Set(timers.filter(t => t.millerUid === user?.uid).map(t => t.millNumber)),
  ).sort((a, b) => a - b)

  // ONE floor-wide check timer; only initialized once at least one mill is running.
  const { isDue, reset } = useFloorMillTimer(orgId, runningMills.length > 0)

  const [tempMaxC, setTempMaxC] = useState(50)
  useEffect(() => {
    if (orgId) apiGet<{ millTempMaxC: number }>('/mill-runs/config')
      .then(c => setTempMaxC(c.millTempMaxC)).catch(() => {})
  }, [orgId])

  if (!orgId) return null
  // Only alert when the floor timer is due AND there are mills to check.
  if (!isDue || runningMills.length === 0) return null

  const resolve = async (payload: CheckPayload) => {
    await apiPost('/mill-runs/check', payload)
    await reset()
  }

  return (
    <MillCheckAlert
      runningMills={runningMills}
      tempMaxC={tempMaxC}
      onResolve={resolve}
    />
  )
}
