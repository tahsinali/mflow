import { useEffect, useState } from 'react'
import { fetchWatchTower, type WatchTowerPayload } from './api'
import { HorizonStrip, AttentionBoard, ConstraintCallout, PulsePane, FreshnessPane } from './panes'
import JobDrill from './JobDrill'

export default function WatchTowerPage() {
  const [data, setData] = useState<WatchTowerPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [drillJobId, setDrillJobId] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const load = () => fetchWatchTower().then(d => live && setData(d)).catch(e => live && setError(String(e)))
    load()
    const id = setInterval(load, 45_000) // 45s poll
    return () => { live = false; clearInterval(id) }
  }, [])

  if (error) return <div className="p-6 text-red-600">Watch tower unavailable: {error}</div>
  if (!data) return <div className="p-6 text-gray-500">Loading watch tower…</div>

  const healthy = data.threats.every(t => t.attentionState === 'ok') && data.stale.length === 0
  // A constraint (a stage with tasks waiting) isn't a delivery threat, but saying "All clear"
  // above the orange constraint bar reads as a contradiction — soften the copy when one is live.
  const hasConstraint = !!data.constraint && data.constraint.waiting > 0

  return (
    <div className="p-4 md:p-6 space-y-4">
      <h1 className="text-xl font-semibold text-gray-800">Watch Tower</h1>
      {healthy && (
        <div className="rounded-lg bg-green-50 text-green-700 px-4 py-6 text-center">
          {hasConstraint
            ? 'Deliveries on track and all tasks reporting — watch the constraint below.'
            : 'All clear — every PO on track, all tasks reporting.'}
        </div>
      )}
      <HorizonStrip threats={data.threats} />
      <ConstraintCallout c={data.constraint} />
      <AttentionBoard jobs={data.threats} onPick={setDrillJobId} />
      {drillJobId && <JobDrill jobId={drillJobId} onClose={() => setDrillJobId(null)} />}
      <section><h2 className="text-sm font-semibold text-gray-600 mb-1">Jobs at each stage — all open POs, where each is working now</h2><PulsePane threats={data.threats} /></section>
      <section><h2 className="text-sm font-semibold text-gray-600 mb-1">Data freshness — tasks that have gone quiet</h2><FreshnessPane stale={data.stale} /></section>
      <a href="/flags" className="text-sm text-blue-600">Live alarms board →</a>
    </div>
  )
}
