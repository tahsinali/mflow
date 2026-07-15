import { useEffect, useState, useCallback } from 'react'
import { Check, CalendarClock } from 'lucide-react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LogEntryModal from './LogEntryModal'
import type { Schedule } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate } from './types'

// Personal due list — open to every role. A worker sees only the schedules assigned to them,
// bucketed overdue / today / upcoming, and records completion (with optional photo) in one tap.
export default function MyCompliancePage() {
  const { user } = useAuth()
  const [data, setData] = useState<{ overdue: Schedule[]; today: Schedule[]; upcoming: Schedule[] }>({ overdue: [], today: [], upcoming: [] })
  const [active, setActive] = useState<Schedule | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try { setData(await apiGet('/compliance/mine')) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const isMgr = (user?.roles ?? []).some(r => ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'].includes(r))

  const Card = ({ s }: { s: Schedule }) => (
    <div className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
      <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[s.type]}`}>{TYPE_LABEL[s.type].split(' ')[0]}</span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-sm">{s.title}</div>
        <div className="text-xs text-gray-400">{s.target ? `${s.target} · ` : ''}Due {fmtDate(s.nextDueAt)}</div>
      </div>
      <button onClick={() => setActive(s)}
        className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 flex items-center gap-1.5 shrink-0">
        <Check className="w-4 h-4" /> Done
      </button>
    </div>
  )

  const Section = ({ label, items, tone }: { label: string; items: Schedule[]; tone: string }) => (
    items.length === 0 ? null : (
      <div className="mb-6">
        <div className={`mb-2 text-xs font-semibold uppercase tracking-wide ${tone}`}>{label}</div>
        <div className="space-y-2">{items.map(s => <Card key={s._id} s={s} />)}</div>
      </div>
    )
  )

  const empty = !loading && data.overdue.length === 0 && data.today.length === 0 && data.upcoming.length === 0

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">My Compliance</h1>
      <p className="text-sm text-gray-500 mb-5">
        Activities assigned to you. Record each as you do it — this is your record for the auditor.
        {!isMgr && <span className="text-indigo-600"> Snap a photo when it helps show the work.</span>}
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {empty && (
        <div className="text-center py-16 text-gray-400">
          <CalendarClock className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing assigned to you right now.</div>
        </div>
      )}

      <Section label="Overdue" items={data.overdue} tone="text-red-600" />
      <Section label="Due today" items={data.today} tone="text-gray-400" />
      <Section label="Upcoming" items={data.upcoming} tone="text-gray-400" />

      {active && (
        <LogEntryModal type={active.type} schedule={active}
          onClose={() => setActive(null)}
          onSaved={() => { setActive(null); load() }} />
      )}
    </div>
  )
}
