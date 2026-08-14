import { useState } from 'react'
import PlanBoard from './PlanBoard'
import PlanHistory from './PlanHistory'
import PlanYield from './PlanYield'

// Shell for the Milling Plan's three tabs. Each tab owns its own full page (data fetching, layout,
// background) — this only renders the tab strip above them, so none of the three had to be restructured
// to share a layout wrapper. Plan/History/Yield read access is the same PLANNER_ROLES set server-side;
// this shell doesn't gate anything itself, it just switches which already-role-gated page is mounted.
type Tab = 'plan' | 'history' | 'yield'
const TABS: { key: Tab; label: string }[] = [
  { key: 'plan', label: 'Plan' },
  { key: 'history', label: 'History' },
  { key: 'yield', label: 'Yield' },
]

export default function MillingPlanPage() {
  const [tab, setTab] = useState<Tab>('plan')
  return (
    <div>
      <div className="bg-gray-50 px-4 pt-4">
        <div className="max-w-4xl mx-auto flex gap-1 border-b border-gray-200">
          {TABS.map(t => (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`px-4 py-2 text-sm font-semibold rounded-t-lg -mb-px border-b-2 ${
                tab === t.key ? 'border-gray-900 text-gray-900' : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'plan' && <PlanBoard />}
      {tab === 'history' && <PlanHistory />}
      {tab === 'yield' && <PlanYield />}
    </div>
  )
}
