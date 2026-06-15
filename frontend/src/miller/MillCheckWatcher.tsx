import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { useAllMillTimers } from './useAllMillTimers'
import { useMillTimer } from './useMillTimer'
import { apiGet, apiPost, apiPatch } from '../api/client'
import MillCheckAlert, { type CheckResult } from './MillCheckAlert'

// One mounted at a time (keyed by millRunId) so the per-mill-run hook is stable.
function MillCheckHandler({ orgId, millRunId, millNumber, checkCount, tempMaxC, onDone }: {
  orgId: string; millRunId: string; millNumber: number; checkCount: number; tempMaxC: number; onDone: () => void
}) {
  const { resetTimer, stopTimer } = useMillTimer(orgId, millRunId)

  const resolve = async (r: CheckResult) => {
    const action = r.action === 'corrected' ? 'corrected' : r.action === 'cooled' ? 'cooled' : null
    await apiPost(`/mill-runs/${millRunId}/checks`, {
      temperature: r.temperature, fineness: r.fineness, action, notes: r.notes,
    })
    if (r.action === 'cooled') {
      await apiPatch(`/mill-runs/${millRunId}`, { to: 'cooling' }); await stopTimer()
    } else if (r.action === 'stopped') {
      await apiPatch(`/mill-runs/${millRunId}`, { to: 'stopped' }); await stopTimer()
    } else {
      await resetTimer(r.temperature) // 'continue' or 'corrected' — keep running
    }
    onDone()
  }

  return <MillCheckAlert millNumber={millNumber} checkCount={checkCount} tempMaxC={tempMaxC} onResolve={resolve} />
}

export default function MillCheckWatcher() {
  const { user } = useAuth()
  const orgId = user?.role === 'miller' ? (user?.orgId ?? '') : ''
  const timers = useAllMillTimers(orgId)
  const [now, setNow] = useState(Date.now())
  const [tempMaxC, setTempMaxC] = useState(50)

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (orgId) apiGet<{ millTempMaxC: number }>('/mill-runs/config')
      .then(c => setTempMaxC(c.millTempMaxC)).catch(() => {})
  }, [orgId])

  if (!orgId) return null
  const overdue = timers.filter(t => t.millerUid === user?.uid).find(t => t.dueAt <= now)
  if (!overdue) return null

  return (
    <MillCheckHandler
      key={overdue.millRunId}
      orgId={orgId}
      millRunId={overdue.millRunId}
      millNumber={overdue.millNumber}
      checkCount={overdue.checkCount}
      tempMaxC={tempMaxC}
      onDone={() => setNow(Date.now())}
    />
  )
}
