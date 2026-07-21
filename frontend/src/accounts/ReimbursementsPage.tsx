import { Receipt } from 'lucide-react'

// Stub — staff reimbursement claims (submit, approve, pay-out). Plant-manager only for now.
export default function ReimbursementsPage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Reimbursements</h1>
      <p className="text-sm text-gray-500 mb-8">
        Track and approve staff out-of-pocket claims.
      </p>
      <div className="text-center py-16 text-gray-400 border border-dashed border-gray-200 rounded-lg">
        <Receipt className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <div className="text-sm">Coming soon.</div>
      </div>
    </div>
  )
}
