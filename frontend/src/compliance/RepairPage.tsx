import { Hammer } from 'lucide-react'

// Stub — the cost-bearing repair record (vendor, parts, cost, downtime) lands here for supervisors
// and managers, and its cost posts to payables (AccountEntry). Wired in the next stage.
export default function RepairPage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Repair</h1>
      <p className="text-sm text-gray-500 mb-8">
        Log a repair with its cost — parts, vendor and downtime. Costs will post to payables.
      </p>
      <div className="text-center py-16 text-gray-400 border border-dashed border-gray-200 rounded-lg">
        <Hammer className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <div className="text-sm">Coming soon.</div>
      </div>
    </div>
  )
}
